import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DynamoDBClient, GetItemCommand, ScanCommand, UpdateItemCommand, type AttributeValue } from '@aws-sdk/client-dynamodb';
import { CLINIC_ID } from '../src/signups.js';

/**
 * Reviews sign-up requests from the public form:
 *
 *   npm run signups -- list    --stage sandbox
 *   npm run signups -- approve --stage sandbox --request <id> [--clinic <link name>]
 *   npm run signups -- reject  --stage sandbox --request <id>
 *
 * Approving adds the clinic to clinics.json. Commit it and merge: Deploy
 * Hosted creates the clinic and wakes it, and its sign-in details appear in
 * Parameter Store for you to send to the contact.
 */

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
const command = argv[0];
const arg = (name: string, fallback?: string) => {
    const i = argv.indexOf(`--${name}`);
    const value = i >= 0 ? argv[i + 1] : undefined;
    if (value) return value;
    if (fallback !== undefined) return fallback;
    throw new Error(`Pass --${name}.`);
};
const stage = arg('stage', 'sandbox');
const table = `nalamdesk-hosted-${stage}-signups`;
const db = new DynamoDBClient({ region: process.env['AWS_REGION'] ?? 'ap-south-1' });
const plain = (item: Record<string, AttributeValue>) => Object.fromEntries(Object.entries(item).map(([k, v]) => [k, v.S ?? v.N ?? '']));

async function list(): Promise<void> {
    const rows: Record<string, string>[] = [];
    let start: Record<string, AttributeValue> | undefined;
    do {
        const page = await db.send(new ScanCommand({ TableName: table, ExclusiveStartKey: start }));
        rows.push(...(page.Items ?? []).map(plain));
        start = page.LastEvaluatedKey;
    } while (start);
    const pending = rows.filter((r) => r['status'] === 'pending').sort((a, b) => a['createdAt']!.localeCompare(b['createdAt']!));
    if (!pending.length) return console.log(`No pending requests (${rows.length} in total).`);
    for (const r of pending) {
        console.log(`${r['requestId']}  ${r['createdAt']}`);
        console.log(`  ${r['clinicName']} (/c/${r['clinicId']}), ${r['city']}`);
        console.log(`  ${r['contactName']} <${r['email']}> ${r['phone']}`);
        if (r['notes']) console.log(`  Notes: ${r['notes']}`);
    }
}

async function decide(status: 'approved' | 'rejected'): Promise<void> {
    const requestId = arg('request');
    const found = await db.send(new GetItemCommand({ TableName: table, Key: { requestId: { S: requestId } } }));
    if (!found.Item) throw new Error(`No request ${requestId} in ${table}.`);
    const request = plain(found.Item);
    if (request['status'] !== 'pending') throw new Error(`Request ${requestId} is already ${request['status']}.`);
    const clinicId = arg('clinic', request['clinicId']);
    if (status === 'approved') {
        if (!CLINIC_ID.test(clinicId)) throw new Error(`"${clinicId}" is not a valid clinic link name.`);
        const file = join(root, 'clinics.json');
        const clinics = JSON.parse(readFileSync(file, 'utf8')) as Record<string, Array<{ id: string; name: string }>>;
        const list = clinics[stage] ??= [];
        if (list.some((c) => c.id === clinicId)) throw new Error(`${clinicId} is already in clinics.json for ${stage}. Pass --clinic with another name.`);
        list.push({ id: clinicId, name: request['clinicName']! });
        writeFileSync(file, `${JSON.stringify(clinics, null, 4)}\n`);
    }
    await db.send(new UpdateItemCommand({
        TableName: table, Key: { requestId: { S: requestId } },
        UpdateExpression: 'SET #s = :s, decidedAt = :t, clinicLink = :c',
        ConditionExpression: '#s = :pending',
        ExpressionAttributeNames: { '#s': 'status' },
        ExpressionAttributeValues: { ':s': { S: status }, ':t': { S: new Date().toISOString() }, ':c': { S: clinicId }, ':pending': { S: 'pending' } }
    }));
    if (status === 'rejected') return console.log(`Rejected ${requestId}. Nothing else changed.`);
    console.log(`Approved ${requestId}: ${request['clinicName']} is now in clinics.json as ${clinicId}.`);
    console.log('');
    console.log('Next:');
    console.log(`  1. Commit cloud/hosted/clinics.json and merge it; Deploy Hosted (${stage}) creates and wakes the clinic.`);
    console.log(`  2. aws ssm get-parameter --with-decryption --name /nalamdesk/hosted/${stage}/clinics/${clinicId}/handoff`);
    console.log(`  3. Send ${request['contactName']} <${request['email']}> the link <front door>/c/${clinicId}, the first join code and`);
    console.log('     the admin password; give the recovery code separately. Then delete the handoff parameter.');
}

const run = command === 'list' ? list() : command === 'approve' ? decide('approved') : command === 'reject' ? decide('rejected') : null;
if (!run) {
    console.error('Use: npm run signups -- list|approve|reject --stage <stage> [--request <id>] [--clinic <name>]');
    process.exit(2);
}
run.catch((error) => {
    console.error(error?.message ?? error);
    process.exit(1);
});
