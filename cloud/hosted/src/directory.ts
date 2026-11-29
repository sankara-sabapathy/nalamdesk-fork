import { DynamoDBClient, GetItemCommand, UpdateItemCommand, ConditionalCheckFailedException, type AttributeValue } from '@aws-sdk/client-dynamodb';

/**
 * One row per clinic: where its vault lives and which MicroVM serves it.
 * Every change is a conditional write on `version`, so two front-door
 * environments can never both start or replace a clinic's VM.
 */

export type ClinicState = 'asleep' | 'booting' | 'serving' | 'handover';

export interface VmRef {
    id: string;
    endpoint: string;
    secret: string;
    startedAt: number;
}

export interface ClinicRecord {
    clinicId: string;
    version: number;
    /** Display name, set when the clinic is added; never changed by the front door. */
    name?: string;
    /** Set by the stack; a disabled clinic never boots. */
    status: 'active' | 'disabled';
    bucket: string;
    prefix: string;
    keyParameter: string;
    roleArn: string;
    state: ClinicState;
    /** When the current state began (ms). */
    stateSince: number;
    vm: VmRef | null;
    standby: VmRef | null;
    /** No handover is tried before this time (after a failed one). */
    handoverNotBefore: number;
    /**
     * Set when the stack adds a clinic: its first VM makes the vault, and the
     * front door clears this once that VM serves.
     */
    provision: ProvisionRequest | null;
}

export interface ProvisionRequest {
    clinicName: string;
    /** SecureString the first VM writes the one-time sign-in details to. */
    handoffParameter: string;
}

export interface Directory {
    get(clinicId: string): Promise<ClinicRecord | null>;
    /** Applies `next` only if the stored version is still `record.version`; returns the stored result or null on a lost race. */
    replace(record: ClinicRecord, next: Omit<ClinicRecord, 'version' | 'clinicId'>): Promise<ClinicRecord | null>;
}

const MUTABLE: Array<keyof ClinicRecord> = ['status', 'bucket', 'prefix', 'keyParameter', 'roleArn', 'state', 'stateSince', 'vm', 'standby', 'handoverNotBefore', 'provision'];

export class DynamoDirectory implements Directory {
    constructor(private readonly table: string, private readonly client = new DynamoDBClient({})) {}

    async get(clinicId: string): Promise<ClinicRecord | null> {
        const res = await this.client.send(new GetItemCommand({ TableName: this.table, Key: { clinicId: { S: clinicId } }, ConsistentRead: true }));
        return res.Item ? decode(res.Item) : null;
    }

    async replace(record: ClinicRecord, next: Omit<ClinicRecord, 'version' | 'clinicId'>): Promise<ClinicRecord | null> {
        const names: Record<string, string> = { '#v': 'version' };
        const values: Record<string, AttributeValue> = { ':expected': { N: String(record.version) }, ':next': { N: String(record.version + 1) } };
        const sets = ['#v = :next'];
        for (const key of MUTABLE) {
            names[`#${key}`] = key;
            values[`:${key}`] = encodeValue((next as any)[key]);
            sets.push(`#${key} = :${key}`);
        }
        try {
            await this.client.send(new UpdateItemCommand({
                TableName: this.table,
                Key: { clinicId: { S: record.clinicId } },
                UpdateExpression: `SET ${sets.join(', ')}`,
                ConditionExpression: '#v = :expected',
                ExpressionAttributeNames: names,
                ExpressionAttributeValues: values
            }));
        } catch (error) {
            if (error instanceof ConditionalCheckFailedException || (error as any)?.name === 'ConditionalCheckFailedException') return null;
            throw error;
        }
        return { ...next, clinicId: record.clinicId, version: record.version + 1 };
    }
}

function encodeValue(value: unknown): AttributeValue {
    if (value === null || value === undefined) return { NULL: true };
    if (typeof value === 'number') return { N: String(value) };
    if (typeof value === 'string') return { S: value };
    return { S: JSON.stringify(value) };
}

export function decode(item: Record<string, AttributeValue>): ClinicRecord {
    const s = (key: string, fallback = '') => item[key]?.S ?? fallback;
    const n = (key: string, fallback = 0) => (item[key]?.N !== undefined ? Number(item[key]!.N) : fallback);
    const vm = (key: string): VmRef | null => (item[key]?.S ? JSON.parse(item[key]!.S!) as VmRef : null);
    return {
        clinicId: s('clinicId'),
        version: n('version'),
        ...(item['name']?.S ? { name: item['name'].S } : {}),
        status: s('status', 'active') === 'disabled' ? 'disabled' : 'active',
        bucket: s('bucket'),
        prefix: s('prefix'),
        keyParameter: s('keyParameter'),
        roleArn: s('roleArn'),
        state: (s('state', 'asleep') as ClinicState),
        stateSince: n('stateSince'),
        vm: vm('vm'),
        standby: vm('standby'),
        handoverNotBefore: n('handoverNotBefore'),
        provision: item['provision']?.S ? JSON.parse(item['provision']!.S!) as ProvisionRequest : null
    };
}

/** For tests and local runs. */
export class MemoryDirectory implements Directory {
    readonly rows = new Map<string, ClinicRecord>();

    async get(clinicId: string): Promise<ClinicRecord | null> {
        const row = this.rows.get(clinicId);
        return row ? structuredClone(row) : null;
    }

    async replace(record: ClinicRecord, next: Omit<ClinicRecord, 'version' | 'clinicId'>): Promise<ClinicRecord | null> {
        const stored = this.rows.get(record.clinicId);
        if (!stored || stored.version !== record.version) return null;
        const updated = { ...structuredClone(next), clinicId: record.clinicId, version: record.version + 1 };
        this.rows.set(record.clinicId, updated);
        return structuredClone(updated);
    }
}
