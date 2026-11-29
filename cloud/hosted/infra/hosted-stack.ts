import * as cdk from 'aws-cdk-lib';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as s3deploy from 'aws-cdk-lib/aws-s3-deployment';
import * as cr from 'aws-cdk-lib/custom-resources';
import type { Construct } from 'constructs';
import { HOOK_PORT } from './image.js';

/**
 * Hosted NalamDesk (docs/architecture/hosted.md): the front door Web Function,
 * the clinic directory, the clinic MicroVM image, and one bucket, role and
 * directory row per clinic in clinics.json. A clinic's first VM makes its
 * vault and key, and leaves the one-time sign-in details in Parameter Store.
 *
 * Cheap by construction: no NAT, no load balancer, no customer-managed KMS
 * keys, on-demand DynamoDB, and no CloudWatch logs unless `logs` is set.
 */

export interface HostedClinic {
    /** Lowercase letters, digits and hyphens; the clinic's link is /c/<id>. */
    id: string;
    name: string;
}

export interface HostedStackProps extends cdk.StackProps {
    stage: string;
    frontDoorDir: string;
    /** The MicroVM image's build context (infra/image.ts). */
    imageDir: string;
    clinics: HostedClinic[];
    /** Writes CloudWatch logs for the front door (3-day retention). Off by default. */
    logs: boolean;
    /** <clinic>.<domain> names a clinic; without it, /c/<clinic> sets a cookie. */
    domain?: string;
    /** Removes the table and buckets with the stack (test stacks). */
    ephemeral: boolean;
    /** Minutes of uptime before a VM is handed over (default 300). Tests shorten it. */
    handoverAfterMinutes?: number;
    /** Minutes without a user request before a clinic sleeps (default 5). */
    idleMinutes?: number;
}

export const HOSTED_LIMITS = {
    // The Web Function service rejects fewer than 2.
    maxEnvironments: 2,
    timeoutSeconds: 900,
    // The service accepts 0, 100, 200 ... 10000.
    rateLimitPerSecond: 100
};

export const clinicRolePrefix = (stage: string) => `nd-hosted-${stage}-clinic-`;
export const clinicParameters = (stage: string, clinicId: string) => `/nalamdesk/hosted/${stage}/clinics/${clinicId}`;
/** The operator console role's name for a stage; deliberately outside the clinic role prefix. */
export const operatorRoleName = (stage: string) => `nd-hosted-${stage}-operator`;
const CLINIC_ID = /^[a-z0-9][a-z0-9-]{1,40}$/;

export class HostedStack extends cdk.Stack {
    constructor(scope: Construct, id: string, props: HostedStackProps) {
        super(scope, id, props);
        const { stage } = props;
        const removalPolicy = props.ephemeral ? cdk.RemovalPolicy.DESTROY : cdk.RemovalPolicy.RETAIN;

        const codeBucket = new s3.Bucket(this, 'Code', {
            versioned: true,
            encryption: s3.BucketEncryption.S3_MANAGED,
            blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
            enforceSSL: true,
            removalPolicy,
            autoDeleteObjects: props.ephemeral,
            lifecycleRules: [{ noncurrentVersionExpiration: cdk.Duration.days(7) }]
        });
        // The Web Function and MicroVM image services read their code from here.
        codeBucket.addToResourcePolicy(new iam.PolicyStatement({
            principals: [new iam.ServicePrincipal('lambda.amazonaws.com')],
            actions: ['s3:GetObject', 's3:GetObjectVersion'],
            resources: [codeBucket.arnForObjects('*')],
            conditions: { StringEquals: { 'aws:SourceAccount': this.account } }
        }));

        const directory = new dynamodb.Table(this, 'Directory', {
            partitionKey: { name: 'clinicId', type: dynamodb.AttributeType.STRING },
            billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
            removalPolicy
        });

        // Requests from the public sign-up form; an operator approves them (scripts/signups.ts).
        const signups = new dynamodb.Table(this, 'Signups', {
            tableName: `nalamdesk-hosted-${stage}-signups`,
            partitionKey: { name: 'requestId', type: dynamodb.AttributeType.STRING },
            billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
            removalPolicy
        });

        // The clinic MicroVM image, built by the service on arm64 from images/<hash>.zip.
        const buildRole = new iam.Role(this, 'ImageBuildRole', {
            assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
            description: 'Builds the hosted NalamDesk MicroVM image'
        });
        codeBucket.grantRead(buildRole, 'images/*');
        const imageCode = new s3deploy.BucketDeployment(this, 'ImageCode', {
            sources: [s3deploy.Source.asset(props.imageDir)],
            destinationBucket: codeBucket,
            destinationKeyPrefix: 'images/',
            extract: false,
            prune: false,
            retainOnDelete: !props.ephemeral
        });
        const image = new lambda.CfnMicrovmImage(this, 'ClinicImage', {
            name: `nalamdesk-hosted-${stage}`,
            description: 'Hosted NalamDesk clinic server',
            baseImageArn: `arn:${this.partition}:lambda:${this.region}:aws:microvm-image:al2023-1`,
            baseImageVersion: '4',
            buildRoleArn: buildRole.roleArn,
            codeArtifact: { uri: cdk.Fn.join('', [`s3://${codeBucket.bucketName}/images/`, cdk.Fn.select(0, imageCode.objectKeys)]) },
            cpuConfigurations: [{ architecture: 'ARM_64' }],
            // The service's only size setting is a minimum; VMs get 4 GB and 2 vCPUs.
            resources: [{ minimumMemoryInMiB: 1024 }],
            hooks: {
                port: HOOK_PORT,
                microvmHooks: { run: 'ENABLED', runTimeoutInSeconds: 30, terminate: 'ENABLED', terminateTimeoutInSeconds: 30 },
                microvmImageHooks: { ready: 'ENABLED', readyTimeoutInSeconds: 300 }
            },
            logging: props.logs ? { cloudWatch: { logGroup: `/nalamdesk/hosted/${stage}/image` } } : { disabled: true },
            additionalOsCapabilities: [],
            egressNetworkConnectors: [`arn:${this.partition}:lambda:${this.region}:aws:network-connector:aws-network-connector:INTERNET_EGRESS`],
            environmentVariables: [],
            tags: [{ key: 'project', value: 'nalamdesk' }, { key: 'component', value: 'hosted' }, { key: 'stage', value: stage }]
        });
        image.node.addDependency(imageCode, buildRole);

        const role = new iam.Role(this, 'FrontDoorRole', {
            assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
            description: 'Hosted NalamDesk front door'
        });
        directory.grant(role, 'dynamodb:GetItem', 'dynamodb:UpdateItem');
        // Only adds requests: it can't read, change or approve them.
        signups.grant(role, 'dynamodb:PutItem');
        role.addToPolicy(new iam.PolicyStatement({
            actions: ['lambda:RunMicrovm', 'lambda:GetMicrovm', 'lambda:TerminateMicrovm', 'lambda:CreateMicrovmAuthToken'],
            resources: ['*']
        }));
        // RunMicrovm also checks the AWS-managed ingress and egress connectors it is given.
        role.addToPolicy(new iam.PolicyStatement({
            actions: ['lambda:PassNetworkConnector'],
            resources: [`arn:${this.partition}:lambda:${this.region}:aws:network-connector:*`]
        }));
        role.addToPolicy(new iam.PolicyStatement({
            actions: ['iam:PassRole'],
            resources: [`arn:${this.partition}:iam::${this.account}:role/${clinicRolePrefix(stage)}*`]
        }));

        // The hosted form of shell access to a self-hosted server: sessions of this
        // role may run the operator console's allow-listed commands on a clinic's
        // VM (desktop/src/server/hosted/console.ts). The VM checks the caller with
        // STS and names the session in the clinic's audit log.
        const operator = new iam.Role(this, 'OperatorRole', {
            roleName: operatorRoleName(stage),
            assumedBy: new iam.AccountRootPrincipal(),
            maxSessionDuration: cdk.Duration.hours(1),
            description: 'Hosted NalamDesk operator console: issue join codes and manage joined computers. No access to patient data.'
        });
        directory.grant(operator, 'dynamodb:GetItem');
        operator.addToPolicy(new iam.PolicyStatement({ actions: ['lambda:GetMicrovm', 'lambda:CreateMicrovmAuthToken'], resources: ['*'] }));
        operator.addToPolicy(new iam.PolicyStatement({ actions: ['cloudformation:DescribeStacks'], resources: [this.stackId] }));

        let telemetryConfig: Record<string, unknown> | undefined;
        if (props.logs) {
            const logGroup = new logs.LogGroup(this, 'FrontDoorLogs', {
                // The Web Function service writes only to groups under /aws/lambda/web/.
                logGroupName: `/aws/lambda/web/nalamdesk-hosted-${stage}`,
                retention: logs.RetentionDays.THREE_DAYS,
                removalPolicy: cdk.RemovalPolicy.DESTROY
            });
            logGroup.grantWrite(role);
            telemetryConfig = { loggingConfig: { logGroup: logGroup.logGroupName, applicationLogLevel: 'INFO', systemLogLevel: 'WARN' } };
        }

        const code = new s3deploy.BucketDeployment(this, 'FrontDoorCode', {
            sources: [s3deploy.Source.asset(props.frontDoorDir)],
            destinationBucket: codeBucket,
            destinationKeyPrefix: 'frontdoor/',
            extract: false,
            prune: false,
            retainOnDelete: !props.ephemeral
        });
        const functionName = `nalamdesk-hosted-${stage}`;
        const fn = new lambda.CfnWebFunction(this, 'FrontDoor', { functionName });
        const revision = new lambda.CfnWebFunctionRevision(this, 'FrontDoorRevision', {
            functionName,
            description: 'Hosted NalamDesk front door',
            buildConfig: {
                codeConfig: {
                    s3Object: {
                        bucket: codeBucket.bucketName,
                        key: cdk.Fn.join('', ['frontdoor/', cdk.Fn.select(0, code.objectKeys)]),
                        versionId: cdk.Fn.select(0, code.objectVersionIds)
                    }
                },
                runtimeConfig: { runtime: 'nodejs24.x' }
            },
            serviceConfig: {
                executionRoleArn: role.roleArn,
                timeoutSeconds: HOSTED_LIMITS.timeoutSeconds,
                environmentVariables: {
                    NODE_ENV: 'production',
                    HOSTED_DIRECTORY_TABLE: directory.tableName,
                    HOSTED_SIGNUP_TABLE: signups.tableName,
                    HOSTED_IMAGE_ARN: image.attrImageArn,
                    HOSTED_IMAGE_VERSION: image.attrLatestActiveImageVersion,
                    HOSTED_LOGS: props.logs ? 'on' : 'off',
                    HOSTED_IDLE_MINUTES: String(props.idleMinutes ?? 5),
                    ...(props.domain ? { HOSTED_DOMAIN: props.domain } : {}),
                    HOSTED_OPERATOR_ROLE_ARN: operator.roleArn,
                    ...(props.handoverAfterMinutes ? {
                        HOSTED_HANDOVER_AFTER_MINUTES: String(props.handoverAfterMinutes),
                        HOSTED_FORCE_HANDOVER_AFTER_MINUTES: String(props.handoverAfterMinutes + 60)
                    } : {})
                },
                ...(telemetryConfig ? { telemetryConfig } : {})
            }
        });
        revision.node.addDependency(fn);
        revision.node.addDependency(code, role);
        const endpoint = new lambda.CfnWebFunctionEndpoint(this, 'FrontDoorEndpoint', {
            functionName,
            endpointName: 'public',
            endpointType: 'HomeRegion',
            // Clinics sign in through NalamDesk itself; the endpoint is public.
            authType: 'ApplicationManaged',
            revisionWeights: [{ revisionId: revision.attrRevisionId, weight: 100 }],
            scalingConfig: { maxEnvironments: HOSTED_LIMITS.maxEnvironments },
            throttleConfig: { rateLimit: HOSTED_LIMITS.rateLimitPerSecond }
        });
        endpoint.node.addDependency(fn);

        new cdk.CfnOutput(this, 'FrontDoorUrl', { value: cdk.Fn.join('', ['https://', endpoint.attrDomainName]) });
        new cdk.CfnOutput(this, 'CodeBucketName', { value: codeBucket.bucketName });
        new cdk.CfnOutput(this, 'DirectoryTableName', { value: directory.tableName });
        new cdk.CfnOutput(this, 'SignupTableName', { value: signups.tableName });
        new cdk.CfnOutput(this, 'OperatorRoleArn', { value: operator.roleArn });
        new cdk.CfnOutput(this, 'ImageArn', { value: image.attrImageArn });
        new cdk.CfnOutput(this, 'ImageVersion', { value: image.attrLatestActiveImageVersion });

        const seen = new Set<string>();
        for (const clinic of props.clinics) {
            if (!CLINIC_ID.test(clinic.id) || seen.has(clinic.id)) throw new Error(`Clinic id "${clinic.id}" is invalid or listed twice.`);
            seen.add(clinic.id);
            this.addClinic(clinic, { stage, directory, removalPolicy, ephemeral: props.ephemeral });
        }
        new cdk.CfnOutput(this, 'Clinics', { value: props.clinics.map((c) => c.id).join(',') || '-' });
    }

    /** One clinic: its own bucket and role, and its directory row (added once, never overwritten). */
    private addClinic(clinic: HostedClinic, ctx: { stage: string; directory: dynamodb.Table; removalPolicy: cdk.RemovalPolicy; ephemeral: boolean }): void {
        const scope = this;
        const id = `Clinic-${clinic.id}`;
        const parameters = clinicParameters(ctx.stage, clinic.id);
        // Patient data: kept when the clinic leaves clinics.json or the stack is deleted, except test stacks.
        const bucket = new s3.Bucket(scope, `${id}-Vault`, {
            versioned: true,
            encryption: s3.BucketEncryption.S3_MANAGED,
            blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
            enforceSSL: true,
            removalPolicy: ctx.removalPolicy,
            autoDeleteObjects: ctx.ephemeral,
            lifecycleRules: [{
                noncurrentVersionExpiration: cdk.Duration.days(7),
                abortIncompleteMultipartUploadAfter: cdk.Duration.days(1),
                expiredObjectDeleteMarker: true
            }]
        });
        const role = new iam.Role(scope, `${id}-Role`, {
            roleName: `${clinicRolePrefix(ctx.stage)}${clinic.id}`.slice(0, 64),
            assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
            description: `Hosted NalamDesk clinic ${clinic.id}`
        });
        bucket.grantReadWrite(role);
        bucket.grantDelete(role);
        // The VM reads its key, and on first boot writes the key and the sign-in handoff.
        role.addToPolicy(new iam.PolicyStatement({
            actions: ['ssm:GetParameter', 'ssm:PutParameter'],
            resources: [`arn:${this.partition}:ssm:${this.region}:${this.account}:parameter${parameters}/*`]
        }));
        const item = {
            clinicId: { S: clinic.id }, version: { N: '1' }, status: { S: 'active' }, name: { S: clinic.name },
            bucket: { S: bucket.bucketName }, prefix: { S: '' }, keyParameter: { S: `${parameters}/key` }, roleArn: { S: role.roleArn },
            state: { S: 'asleep' }, stateSince: { N: '0' }, vm: { NULL: true }, standby: { NULL: true }, handoverNotBefore: { N: '0' },
            provision: { S: cdk.Stack.of(this).toJsonString({ clinicName: clinic.name, handoffParameter: `${parameters}/handoff` }) }
        };
        const row = new cr.AwsCustomResource(scope, `${id}-Row`, {
            onCreate: {
                service: 'DynamoDB',
                action: 'putItem',
                parameters: { TableName: ctx.directory.tableName, Item: item, ConditionExpression: 'attribute_not_exists(clinicId)' },
                physicalResourceId: cr.PhysicalResourceId.of(`${ctx.stage}:${clinic.id}`),
                // A table kept from an earlier stack already has the row; leave it.
                ignoreErrorCodesMatching: 'ConditionalCheckFailedException'
            },
            onDelete: {
                service: 'DynamoDB',
                action: 'updateItem',
                parameters: {
                    TableName: ctx.directory.tableName, Key: { clinicId: { S: clinic.id } },
                    UpdateExpression: 'SET #s = :d', ExpressionAttributeNames: { '#s': 'status' }, ExpressionAttributeValues: { ':d': { S: 'disabled' } }
                },
                ignoreErrorCodesMatching: '.*'
            },
            policy: cr.AwsCustomResourcePolicy.fromSdkCalls({ resources: [ctx.directory.tableArn] }),
            installLatestAwsSdk: false
        });
        row.node.addDependency(role, bucket);
    }
}
