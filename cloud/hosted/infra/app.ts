import * as cdk from 'aws-cdk-lib';
import { bundleFrontDoor } from './bundle.js';
import { HostedStack } from './hosted-stack.js';

const app = new cdk.App();
const stage = app.node.tryGetContext('stage') ?? 'sandbox';
const flag = (name: string) => ['on', 'true', '1'].includes(String(app.node.tryGetContext(name) ?? '').toLowerCase());

new HostedStack(app, `NalamDeskHosted-${stage}`, {
    env: { account: process.env['CDK_DEFAULT_ACCOUNT'], region: process.env['CDK_DEFAULT_REGION'] ?? 'ap-south-1' },
    stage,
    frontDoorDir: app.node.tryGetContext('frontDoorDir') ?? bundleFrontDoor(),
    logs: flag('hostedLogs'),
    ephemeral: flag('ephemeral'),
    ...(app.node.tryGetContext('idleMinutes') ? { idleMinutes: Number(app.node.tryGetContext('idleMinutes')) } : {}),
    ...(app.node.tryGetContext('handoverMinutes') ? { handoverAfterMinutes: Number(app.node.tryGetContext('handoverMinutes')) } : {}),
    ...(app.node.tryGetContext('domain') ? { domain: app.node.tryGetContext('domain') } : {}),
    tags: { project: 'nalamdesk', component: 'hosted', stage }
});
