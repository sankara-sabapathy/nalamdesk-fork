import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { CONSOLE_BODY_HEADER, CONSOLE_CLINIC_HEADER, sessionNameFor, signConsoleCommand } from '../scripts/console-client.js';

describe('operator console client', () => {
    it('signs an STS request bound to the clinic and the exact command', async () => {
        const now = new Date('2027-01-15T08:00:00Z');
        const envelope = await signConsoleCommand({
            clinicId: 'demo-clinic', region: 'ap-south-1', command: { command: 'join-code', name: 'Front desk', minutes: 60 }, reason: 'Ticket 42',
            credentials: { accessKeyId: 'ASIAEXAMPLEEXAMPLE', secretAccessKey: 'secret', sessionToken: 'token' }, now
        });
        const request = JSON.parse(envelope.request);
        expect(request).toMatchObject({ command: 'join-code', name: 'Front desk', minutes: 60, reason: 'Ticket 42', issuedAt: now.getTime() });
        expect(request.nonce).toMatch(/^[0-9a-f]{32}$/);
        expect(envelope.proof['host']).toBe('sts.ap-south-1.amazonaws.com');
        expect(envelope.proof[CONSOLE_CLINIC_HEADER]).toBe('demo-clinic');
        expect(envelope.proof[CONSOLE_BODY_HEADER]).toBe(createHash('sha256').update(envelope.request).digest('hex'));
        expect(envelope.proof['x-amz-security-token']).toBe('token');
        expect(envelope.proof['x-amz-date']).toBe('20270115T080000Z');
        const signed = /SignedHeaders=([^,]+)/.exec(envelope.proof['authorization']!)![1]!.split(';');
        expect(signed).toEqual(expect.arrayContaining(['host', 'x-amz-date', CONSOLE_CLINIC_HEADER, CONSOLE_BODY_HEADER]));
        expect(envelope.proof['authorization']).toContain('/ap-south-1/sts/aws4_request');
    });

    it('names the session after the caller', () => {
        expect(sessionNameFor('arn:aws:iam::123456789012:user/asha')).toBe('asha');
        expect(sessionNameFor('arn:aws:sts::123456789012:assumed-role/AWSReservedSSO_Admin_ab12/asha@clinic.in')).toBe('asha@clinic.in');
        expect(sessionNameFor('arn:aws:sts::123456789012:assumed-role/X/a b:c')).toBe('a-b-c');
    });
});

describe('clinic VMs and the operator console', () => {
    it('tells each VM which role may run console commands', async () => {
        const { MicrovmControl } = await import('../src/vms.js');
        const sent: any[] = [];
        const client = { send: async (command: any) => { sent.push(command.input); return { microvmId: 'vm-1', endpoint: 'vm-1.example' }; } };
        const settings = { region: 'ap-south-1', imageArn: async () => ({ arn: 'img', version: '1' }), idleMinutes: 5, suspendedSeconds: 60, maxDurationSeconds: 100, logs: false };
        const record: any = { clinicId: 'demo-clinic', bucket: 'b', prefix: '', keyParameter: '/k', roleArn: 'r', provision: null };
        await new MicrovmControl({ ...settings, operatorRoleArn: 'arn:aws:iam::123456789012:role/nd-hosted-test-operator' }, client as any).run(record, 'serve');
        await new MicrovmControl(settings, client as any).run(record, 'serve');
        expect(JSON.parse(sent[0].runHookPayload).operatorRoleArn).toBe('arn:aws:iam::123456789012:role/nd-hosted-test-operator');
        expect(JSON.parse(sent[1].runHookPayload).operatorRoleArn).toBeUndefined();
    });
});
