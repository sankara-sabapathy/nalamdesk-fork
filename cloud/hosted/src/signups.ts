import { randomBytes } from 'node:crypto';
import { DynamoDBClient, PutItemCommand } from '@aws-sdk/client-dynamodb';

/**
 * Sign-up requests from the public form. A request only records what the
 * clinic told us; an operator approves it (scripts/signups.ts), which adds
 * the clinic to clinics.json for the next deploy. Nothing here creates AWS
 * resources, so the front door never can.
 */

export interface SignupRequest {
    clinicName: string;
    /** The clinic's link name, /c/<clinicId>. */
    clinicId: string;
    contactName: string;
    email: string;
    phone: string;
    city: string;
    notes: string;
}

export interface StoredSignup extends SignupRequest {
    requestId: string;
    status: 'pending' | 'approved' | 'rejected';
    createdAt: string;
    sourceIp: string;
}

export interface SignupStore {
    add(request: SignupRequest, sourceIp: string): Promise<StoredSignup>;
}

export const CLINIC_ID = /^[a-z0-9][a-z0-9-]{1,40}$/;
/** Names that would read as NalamDesk itself or clash with front-door paths. */
const RESERVED = new Set(['admin', 'api', 'app', 'c', 'go', 'help', 'login', 'nalamdesk', 'signin', 'signup', 'support', 'switch', 'www', 'demo']);

const LIMITS = { clinicName: 120, contactName: 80, email: 120, phone: 20, city: 60, notes: 500 };

/** Lowercase letters, digits and single hyphens, from a clinic's name. */
export function suggestClinicId(name: string): string {
    return name.normalize('NFKD').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 41).replace(/-+$/, '');
}

export type SignupField = keyof SignupRequest;

/** Checks a submitted form; returns the clean request or a message per bad field. */
export function validateSignup(form: Record<string, string>): { request: SignupRequest } | { errors: Partial<Record<SignupField, string>> } {
    const text = (name: keyof typeof LIMITS) => String(form[name] ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
    const errors: Partial<Record<SignupField, string>> = {};
    const clinicName = text('clinicName');
    const contactName = text('contactName');
    const email = text('email').toLowerCase();
    const phone = text('phone').replace(/[\s()-]/g, '');
    const city = text('city');
    const notes = String(form['notes'] ?? '').replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, ' ').trim();
    const clinicId = String(form['clinicId'] ?? '').trim().toLowerCase() || suggestClinicId(clinicName);

    if (clinicName.length < 3) errors.clinicName = 'Enter your clinic or hospital name.';
    for (const [field, value] of Object.entries({ clinicName, contactName, email, phone, city, notes })) {
        if (value.length > LIMITS[field as keyof typeof LIMITS]) errors[field as SignupField] = `Keep this under ${LIMITS[field as keyof typeof LIMITS]} characters.`;
    }
    const linkGiven = String(form['clinicId'] ?? '').trim() !== '';
    // A link made from a name that is itself wrong would only repeat the name's error.
    if (!linkGiven && errors.clinicName) {
        // Nothing to add.
    } else if (!CLINIC_ID.test(clinicId) || clinicId.includes('--')) {
        errors.clinicId = 'Use 2 to 41 lowercase letters, digits and single hyphens, starting with a letter or digit.';
    } else if (RESERVED.has(clinicId)) {
        errors.clinicId = 'That name is reserved. Pick another.';
    }
    if (contactName.length < 2) errors.contactName = 'Enter your name.';
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) errors.email = 'Enter an email address we can reach you at.';
    if (!/^\+?[0-9]{8,15}$/.test(phone)) errors.phone = 'Enter a phone number, digits only, with country code if outside India.';
    if (city.length < 2) errors.city = 'Enter your city or town.';
    if (Object.keys(errors).length) return { errors };
    return { request: { clinicName, clinicId, contactName, email, phone, city, notes } };
}

/**
 * Per-address and overall limits, per front-door environment. A spike past
 * them is turned away; real clinics sign up once.
 */
export class SignupLimiter {
    private readonly hits = new Map<string, number[]>();
    private all: number[] = [];

    constructor(private readonly perIpPerHour = 5, private readonly totalPerHour = 60, private readonly now: () => number = Date.now) {}

    allow(ip: string): boolean {
        const since = this.now() - 3_600_000;
        this.all = this.all.filter((t) => t > since);
        const mine = (this.hits.get(ip) ?? []).filter((t) => t > since);
        if (mine.length >= this.perIpPerHour || this.all.length >= this.totalPerHour) {
            this.hits.set(ip, mine);
            return false;
        }
        mine.push(this.now());
        this.all.push(this.now());
        this.hits.set(ip, mine);
        if (this.hits.size > 10_000) this.hits.clear();
        return true;
    }
}

function record(request: SignupRequest, sourceIp: string): StoredSignup {
    const createdAt = new Date().toISOString();
    return { ...request, requestId: `${createdAt.slice(0, 10)}-${randomBytes(4).toString('hex')}`, status: 'pending', createdAt, sourceIp };
}

export class DynamoSignupStore implements SignupStore {
    constructor(private readonly table: string, private readonly client = new DynamoDBClient({})) {}

    async add(request: SignupRequest, sourceIp: string): Promise<StoredSignup> {
        const stored = record(request, sourceIp);
        const item = Object.fromEntries(Object.entries(stored).map(([k, v]) => [k, { S: String(v) }]));
        await this.client.send(new PutItemCommand({ TableName: this.table, Item: item, ConditionExpression: 'attribute_not_exists(requestId)' }));
        return stored;
    }
}

export class MemorySignupStore implements SignupStore {
    readonly rows: StoredSignup[] = [];

    async add(request: SignupRequest, sourceIp: string): Promise<StoredSignup> {
        const stored = record(request, sourceIp);
        this.rows.push(stored);
        return stored;
    }
}
