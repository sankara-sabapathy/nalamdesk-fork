import { DeleteItemCommand, DynamoDBClient, GetItemCommand } from '@aws-sdk/client-dynamodb';
import { DeleteRoleCommand, DeleteRolePolicyCommand, IAMClient } from '@aws-sdk/client-iam';
import { LambdaMicrovmsClient, TerminateMicrovmCommand } from '@aws-sdk/client-lambda-microvms';
import { DeleteBucketCommand, DeleteObjectsCommand, ListObjectVersionsCommand, S3Client } from '@aws-sdk/client-s3';
import { DeleteParameterCommand, SSMClient } from '@aws-sdk/client-ssm';
import { decode } from '../src/directory.js';
import { arg, hasFlag, region, stackOutputs } from './common.js';

/**
 * Removes a hosted clinic and ALL of its data (every vault version):
 *
 *   npm run delete-clinic -- --stage sandbox --clinic sunrise --yes
 */

async function main(): Promise<void> {
    const stage = arg('stage', 'sandbox');
    const clinicId = arg('clinic');
    if (!hasFlag('yes')) throw new Error('This deletes the clinic and every copy of its data. Add --yes to confirm.');
    const outputs = await stackOutputs(stage);
    const dynamo = new DynamoDBClient({ region });
    const item = (await dynamo.send(new GetItemCommand({ TableName: outputs.DirectoryTableName, Key: { clinicId: { S: clinicId } }, ConsistentRead: true }))).Item;
    if (!item) throw new Error(`${clinicId} is not in the directory.`);
    const row = decode(item);

    const microvms = new LambdaMicrovmsClient({ region });
    for (const vm of [row.vm, row.standby]) {
        if (vm) await microvms.send(new TerminateMicrovmCommand({ microvmIdentifier: vm.id })).catch(() => undefined);
    }
    await dynamo.send(new DeleteItemCommand({ TableName: outputs.DirectoryTableName, Key: { clinicId: { S: clinicId } } }));

    const s3 = new S3Client({ region });
    for (;;) {
        const page = await s3.send(new ListObjectVersionsCommand({ Bucket: row.bucket })).catch((error) => {
            if (error?.name === 'NoSuchBucket') return null;
            throw error;
        });
        if (!page) break;
        const objects = [...(page.Versions ?? []), ...(page.DeleteMarkers ?? [])].map((v) => ({ Key: v.Key!, VersionId: v.VersionId! }));
        if (!objects.length) {
            await s3.send(new DeleteBucketCommand({ Bucket: row.bucket }));
            break;
        }
        await s3.send(new DeleteObjectsCommand({ Bucket: row.bucket, Delete: { Objects: objects, Quiet: true } }));
    }
    await new SSMClient({ region }).send(new DeleteParameterCommand({ Name: row.keyParameter })).catch(() => undefined);
    const iam = new IAMClient({ region });
    const roleName = row.roleArn.split('/').pop()!;
    await iam.send(new DeleteRolePolicyCommand({ RoleName: roleName, PolicyName: 'clinic-vault' })).catch(() => undefined);
    await iam.send(new DeleteRoleCommand({ RoleName: roleName })).catch(() => undefined);
    console.log(`Deleted ${clinicId}: VMs, directory row, bucket ${row.bucket}, key and role.`);
}

main().catch((error) => {
    console.error(error?.message ?? error);
    process.exit(1);
});
