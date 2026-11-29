import * as cdk from 'aws-cdk-lib';
import { readFileSync } from 'node:fs';
import { bundleFrontDoor } from './bundle.js';
import { HostedStack, type HostedClinic } from './hosted-stack.js';
import { stageImage } from './image.js';

const app = new cdk.App();
const stage = app.node.tryGetContext('stage') ?? 'sandbox';
// The clinics each stage runs. Removing one disables it; its bucket is kept.
const clinics: HostedClinic[] = JSON.parse(readFileSync(new URL('../clinics.json', import.meta.url), 'utf8'))[stage] ?? [];
const flag = (name: string) => ['on', 'true', '1'].includes(String(app.node.tryGetContext(name) ?? '').toLowerCase());

new HostedStack(app, `NalamDeskHosted-${stage}`, {
    env: { account: process.env['CDK_DEFAULT_ACCOUNT'], region: process.env['CDK_DEFAULT_REGION'] ?? 'ap-south-1' },
    stage,
    frontDoorDir: app.node.tryGetContext('frontDoorDir') ?? bundleFrontDoor(),
    imageDir: app.node.tryGetContext('imageDir') ?? stageImage(),
    clinics,
    logs: flag('hostedLogs'),
    ephemeral: flag('ephemeral'),
    ...(app.node.tryGetContext('idleMinutes') ? { idleMinutes: Number(app.node.tryGetContext('idleMinutes')) } : {}),
    ...(app.node.tryGetContext('handoverMinutes') ? { handoverAfterMinutes: Number(app.node.tryGetContext('handoverMinutes')) } : {}),
    ...(app.node.tryGetContext('domain') ? { domain: app.node.tryGetContext('domain') } : {}),
    tags: { project: 'nalamdesk', component: 'hosted', stage }
});
