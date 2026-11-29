import { randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DynamoDBClient, PutItemCommand } from '@aws-sdk/client-dynamodb';
import { CreateRoleCommand, IAMClient, PutRolePolicyCommand } from '@aws-sdk/client-iam';
import {
    CreateBucketCommand, PutBucketLifecycleConfigurationCommand, PutBucketTaggingCommand, PutBucketVersioningCommand,
    PutPublicAccessBlockCommand, S3Client
} from '@aws-sdk/client-s3';
import { PutParameterCommand, SSMClient } from '@aws-sdk/client-ssm';
import { arg, region, sleep, stackOutputs } from './common.js';

/**
 * Signs a clinic up for hosted NalamDesk:
 *
 *   npm run create-clinic -- --stage sandbox --clinic sunrise --name "Sunrise Clinic"
 *
 * Creates the clinic's own bucket, key (Parameter Store SecureString) and
 * IAM role, makes its vault with `nalamdesk-server init` on this machine,
 * uploads it, and adds the clinic to the directory. Prints the clinic's
 * link, admin password, recovery code and first join code once.
 * Needs `npm ci` and the native rebuild in desktop/ (this machine runs init).
 */

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const desktop = join(root, '..', '..', 'desktop');

async function main(): Promise<void> {
    const stage = arg('stage', 'sandbox');
    const clinicId = arg('clinic');
    const clinicName = arg('name');
    if (!/^[a-z0-9][a-z0-9-]{1,40}$/.test(clinicId)) throw new Error('--clinic must be 2 to 41 lowercase letters, digits or hyphens.');
    const outputs = await stackOutputs(stage);
    const account = outputs.ImageBuildRoleArn.split(':')[4]!;
    const bucket = `nd-hosted-${stage}-${clinicId}-${account}`.slice(0, 63).replace(/-+$/, '');
    const keyParameter = `/nalamdesk/hosted/${stage}/clinics/${clinicId}/key`;
    const roleName = `${outputs.ClinicRolePrefix}${clinicId}`.slice(0, 64);
    const tags = [{ Key: 'project', Value: 'nalamdesk' }, { Key: 'component', Value: 'hosted' }, { Key: 'stage', Value: stage }, { Key: 'clinic', Value: clinicId }];

    // 1. The clinic's bucket: private, SSE-S3, old object versions kept 7 days.
    const s3 = new S3Client({ region });
    await s3.send(new CreateBucketCommand({ Bucket: bucket, CreateBucketConfiguration: { LocationConstraint: region as any } }));
    await s3.send(new PutPublicAccessBlockCommand({ Bucket: bucket, PublicAccessBlockConfiguration: { BlockPublicAcls: true, IgnorePublicAcls: true, BlockPublicPolicy: true, RestrictPublicBuckets: true } }));
    await s3.send(new PutBucketVersioningCommand({ Bucket: bucket, VersioningConfiguration: { Status: 'Enabled' } }));
    await s3.send(new PutBucketLifecycleConfigurationCommand({ Bucket: bucket, LifecycleConfiguration: { Rules: [{
        ID: 'expire-old-versions', Status: 'Enabled', Filter: { Prefix: '' },
        NoncurrentVersionExpiration: { NoncurrentDays: 7 }, AbortIncompleteMultipartUpload: { DaysAfterInitiation: 1 },
        Expiration: { ExpiredObjectDeleteMarker: true }
    }] } }));
    await s3.send(new PutBucketTaggingCommand({ Bucket: bucket, Tagging: { TagSet: tags } }));
    console.log(`Bucket ${bucket} created.`);

    // 2. The vault key, never written to the bucket.
    const key = randomBytes(32);
    await new SSMClient({ region }).send(new PutParameterCommand({
        Name: keyParameter, Type: 'SecureString', Value: key.toString('base64'), Tier: 'Standard',
        Description: `Hosted NalamDesk vault key for ${clinicId}`, Tags: tags
    }));

    // 3. The role its MicroVM runs as: this clinic's bucket and key only.
    const iam = new IAMClient({ region });
    const role = await iam.send(new CreateRoleCommand({
        RoleName: roleName, Tags: tags, Description: `Hosted NalamDesk clinic ${clinicId}`,
        AssumeRolePolicyDocument: JSON.stringify({ Version: '2012-10-17', Statement: [{ Effect: 'Allow', Principal: { Service: 'lambda.amazonaws.com' }, Action: 'sts:AssumeRole' }] })
    }));
    await iam.send(new PutRolePolicyCommand({ RoleName: roleName, PolicyName: 'clinic-vault', PolicyDocument: JSON.stringify({
        Version: '2012-10-17',
        Statement: [
            { Effect: 'Allow', Action: ['s3:GetObject', 's3:PutObject', 's3:DeleteObject'], Resource: `arn:aws:s3:::${bucket}/*` },
            { Effect: 'Allow', Action: ['s3:ListBucket'], Resource: `arn:aws:s3:::${bucket}` },
            { Effect: 'Allow', Action: ['ssm:GetParameter'], Resource: `arn:aws:ssm:${region}:${account}:parameter${keyParameter}` }
        ]
    }) }));

    // 4. The vault, made here with the regular server CLI, then uploaded.
    const work = mkdtempSync(join(tmpdir(), `nd-clinic-${clinicId}-`));
    try {
        const keyFile = join(work, 'vault.key');
        const passwordFile = join(work, 'admin-password');
        writeFileSync(keyFile, key, { mode: 0o600 });
        const adminPassword = randomBytes(12).toString('base64url');
        writeFileSync(passwordFile, adminPassword, { mode: 0o600 });
        const env = {
            ...process.env, NALAMDESK_NO_DOTENV: '1', NALAMDESK_DATA_DIR: join(work, 'data'), NALAMDESK_KEY_FILE: keyFile,
            NALAMDESK_KEY_PROVIDER: 'key-file', NALAMDESK_ADMIN_PASSWORD_FILE: passwordFile, NALAMDESK_STATIC_PATH: work,
            HOSTED_BUCKET: bucket, AWS_REGION: region
        };
        const init = execFileSync('node', [join(desktop, 'dist/server/server/headless/main.js'), 'init', '--clinic-name', clinicName], { env, encoding: 'utf8' });
        const recoveryCode = /Recovery code:\s+(\S+)/.exec(init)?.[1];
        if (!recoveryCode) throw new Error(`init did not print a recovery code:\n${init}`);
        const seeded = execFileSync('node', [join(desktop, 'dist/server/server/hosted/main.js'), 'seed'], { env, encoding: 'utf8' });
        const joinCode = /First join code \(valid 24 hours\): (\S+)/.exec(seeded)?.[1];

        // 5. The directory row; the front door boots the clinic on its first sign-in.
        await new DynamoDBClient({ region }).send(new PutItemCommand({
            TableName: outputs.DirectoryTableName,
            ConditionExpression: 'attribute_not_exists(clinicId)',
            Item: {
                clinicId: { S: clinicId }, version: { N: '1' }, status: { S: 'active' }, name: { S: clinicName },
                bucket: { S: bucket }, prefix: { S: '' }, keyParameter: { S: keyParameter }, roleArn: { S: role.Role!.Arn! },
                state: { S: 'asleep' }, stateSince: { N: String(Date.now()) }, vm: { NULL: true }, standby: { NULL: true },
                handoverNotBefore: { N: '0' }, createdAt: { S: new Date().toISOString() }
            }
        }));
        // New roles take a few seconds before Lambda can assume them.
        await sleep(10_000);

        console.log('');
        console.log(`${clinicName} is ready.`);
        console.log(`  Link:            ${outputs.FrontDoorUrl}/c/${clinicId}`);
        console.log('  Admin user:      admin');
        console.log(`  Admin password:  ${adminPassword}   (ask them to change it after signing in)`);
        console.log(`  Recovery code:   ${recoveryCode}   (give it to the clinic to keep offline)`);
        if (joinCode) console.log(`  First join code: ${joinCode}   (works once, for 24 hours)`);
        console.log('These are shown once and stored nowhere else.');
    } finally {
        rmSync(work, { recursive: true, force: true });
    }
}

main().catch((error) => {
    console.error(error?.message ?? error);
    process.exit(1);
});
