import { CloudFormationClient, DescribeStacksCommand } from '@aws-sdk/client-cloudformation';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { CreateMicrovmAuthTokenCommand, LambdaMicrovmsClient } from '@aws-sdk/client-lambda-microvms';
import { AssumeRoleCommand, GetCallerIdentityCommand, STSClient } from '@aws-sdk/client-sts';
import { DynamoDirectory } from '../src/directory.js';
import { signConsoleCommand, sessionNameFor, type ConsoleCommandInput, type Credentials } from './console-client.js';
import { AGENT_PORT } from '../src/vms.js';

/**
 * The hosted operator console: what `nalamdesk-server join-code` and
 * `devices` are on a self-hosted server's machine, for a hosted clinic.
 *
 *   npm run console -- --stage sandbox --clinic demo-clinic --reason "Ticket 42" join-code [--name "Front desk"] [--minutes 60]
 *   npm run console -- --stage sandbox --clinic demo-clinic --reason "Ticket 42" devices list
 *   npm run console -- --stage sandbox --clinic demo-clinic --reason "Ticket 42" devices revoke <id>
 *
 * Runs as a session of the stage's operator role (nd-hosted-<stage>-operator),
 * named after you. The clinic's VM checks that with STS and records your
 * session, ARN and reason in the clinic's audit log. Wakes the clinic if it
 * is asleep. Verify who is asking before you send anyone a join code.
 */

const argv = process.argv.slice(2);
const flag = (name: string) => {
    const i = argv.indexOf(`--${name}`);
    if (i < 0) return undefined;
    const value = argv[i + 1];
    argv.splice(i, 2);
    return value;
};
const stage = flag('stage') ?? 'sandbox';
const clinicId = flag('clinic');
const reason = flag('reason');
const name = flag('name');
const minutes = flag('minutes');
const region = process.env['AWS_REGION'] ?? 'ap-south-1';

function command(): ConsoleCommandInput {
    const [first, second, third] = argv;
    if (first === 'join-code') return { command: 'join-code', ...(name ? { name } : {}), ...(minutes ? { minutes: Number(minutes) } : {}) };
    if (first === 'devices' && second === 'list') return { command: 'devices-list' };
    if (first === 'devices' && second === 'revoke' && third) return { command: 'devices-revoke', deviceId: third };
    throw new Error('Usage: npm run console -- --stage <stage> --clinic <id> --reason "<why>" join-code [--name <computer>] [--minutes <n>] | devices list | devices revoke <id>');
}

/** The operator role's credentials, in a session named after the caller. */
async function operatorCredentials(roleArn: string): Promise<Credentials> {
    const sts = new STSClient({ region });
    const me = await sts.send(new GetCallerIdentityCommand({}));
    const roleName = roleArn.split('/').pop()!;
    const credentials = await sts.config.credentials();
    if (me.Arn?.includes(`:assumed-role/${roleName}/`)) return credentials;
    const assumed = await sts.send(new AssumeRoleCommand({ RoleArn: roleArn, RoleSessionName: sessionNameFor(me.Arn ?? ''), DurationSeconds: 900 }));
    const c = assumed.Credentials;
    if (!c?.AccessKeyId || !c.SecretAccessKey) throw new Error(`Could not assume ${roleArn}.`);
    return { accessKeyId: c.AccessKeyId, secretAccessKey: c.SecretAccessKey, sessionToken: c.SessionToken };
}

async function main(): Promise<void> {
    if (!clinicId) throw new Error('Pass --clinic.');
    if (!reason || reason.trim().length < 3) throw new Error('Pass --reason, e.g. the support ticket. It goes in the clinic\'s audit log.');
    const input = command();

    const stack = await new CloudFormationClient({ region }).send(new DescribeStacksCommand({ StackName: `NalamDeskHosted-${stage}` }));
    const outputs = Object.fromEntries((stack.Stacks?.[0]?.Outputs ?? []).map((o) => [o.OutputKey, o.OutputValue]));
    const roleArn = outputs['OperatorRoleArn'];
    if (!roleArn) throw new Error(`NalamDeskHosted-${stage} has no operator role yet. Deploy the stack first.`);
    const credentials = await operatorCredentials(roleArn);
    const directory = new DynamoDirectory(outputs['DirectoryTableName']!, new DynamoDBClient({ region, credentials }));

    // A sleeping clinic is woken through the front door, like a user opening it.
    let row = await directory.get(clinicId);
    if (!row || row.status !== 'active') throw new Error(`No active clinic ${clinicId} in ${stage}.`);
    for (let attempt = 0; row.state !== 'serving' || !row.vm; attempt++) {
        if (attempt === 0) console.error(`${clinicId} is ${row.state}; waking it.`);
        if (attempt >= 20) throw new Error(`${clinicId} did not start.`);
        await fetch(`${outputs['FrontDoorUrl']}/api/server/hello`, {
            headers: { cookie: `nd_clinic=${clinicId}`, 'x-nalamdesk-protocol': '1', 'x-nalamdesk-wake': '1' },
            signal: AbortSignal.timeout(45_000)
        }).catch(() => undefined);
        await new Promise((resolve) => setTimeout(resolve, 3_000));
        row = (await directory.get(clinicId))!;
    }

    const token = await new LambdaMicrovmsClient({ region, credentials }).send(new CreateMicrovmAuthTokenCommand({
        microvmIdentifier: row.vm.id, expirationInMinutes: 15, allowedPorts: [{ port: AGENT_PORT }]
    } as any));
    const parts = (token.authToken ?? {}) as Record<string, string>;
    const proxyAuth = parts['X-aws-proxy-auth'] ?? parts['x-aws-proxy-auth'] ?? Object.values(parts)[0];
    if (!proxyAuth) throw new Error('CreateMicrovmAuthToken returned no token.');

    const envelope = await signConsoleCommand({ clinicId, region, command: input, reason: reason.trim(), credentials });
    const res = await fetch(`https://${row.vm.endpoint}/_hosted/console`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-aws-proxy-auth': proxyAuth, 'x-aws-proxy-port': String(AGENT_PORT) },
        body: JSON.stringify(envelope),
        signal: AbortSignal.timeout(60_000)
    });
    const body = await res.json().catch(() => null) as any;
    if (!res.ok) throw new Error(`The clinic refused the command: HTTP ${res.status} ${body?.error ?? ''} ${body?.message ?? ''}`.trim());

    if (input.command === 'join-code') {
        console.log(`Join code${body.deviceName ? ` for "${body.deviceName}"` : ''}:\n\n  ${body.code}\n\nIt works once, until ${body.expiresAt}. Send it only to the person you verified.`);
    } else if (input.command === 'devices-list') {
        const devices = body.devices as Array<{ id: string; name: string; joinedAt: number; lastSeenAt: number | null; revokedAt: number | null }>;
        if (!devices.length) console.log('No computers have joined.');
        for (const d of devices) {
            const seen = d.lastSeenAt ? new Date(d.lastSeenAt).toISOString().slice(0, 16) : '-';
            console.log(`${d.id}  ${d.name}  joined ${new Date(d.joinedAt).toISOString().slice(0, 10)}  last seen ${seen}${d.revokedAt ? '  (revoked)' : ''}`);
        }
    } else {
        console.log(body.revoked ? `Revoked ${input.deviceId}.` : `No active computer ${input.deviceId}.`);
    }
}

main().catch((error) => {
    console.error(error?.message ?? error, error?.cause ? `(${error.cause.code ?? error.cause.message ?? error.cause})` : '');
    process.exit(1);
});
