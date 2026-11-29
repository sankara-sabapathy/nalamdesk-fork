import * as cdk from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { HostedStack } from '../infra/hosted-stack.js';

function synth(logs: boolean) {
    const dir = mkdtempSync(join(tmpdir(), 'frontdoor-'));
    writeFileSync(join(dir, 'index.js'), '');
    const app = new cdk.App();
    const stack = new HostedStack(app, 'Test', { env: { account: '111111111111', region: 'ap-south-1' }, stage: 'test', frontDoorDir: dir, logs, ephemeral: true });
    return Template.fromStack(stack);
}

describe('HostedStack', () => {
    it('keeps the cheap shape: no VPC, NAT or customer keys, on-demand table', () => {
        const t = synth(false);
        for (const type of ['AWS::EC2::VPC', 'AWS::EC2::NatGateway', 'AWS::KMS::Key', 'AWS::ElasticLoadBalancingV2::LoadBalancer']) {
            expect(Object.keys(t.findResources(type))).toHaveLength(0);
        }
        t.hasResourceProperties('AWS::DynamoDB::Table', { BillingMode: 'PAY_PER_REQUEST' });
        t.hasResourceProperties('AWS::Lambda::WebFunctionEndpoint', { AuthType: 'ApplicationManaged', ScalingConfig: { MaxEnvironments: 2 } });
    });

    it('writes no logs unless asked', () => {
        expect(Object.keys(synth(false).findResources('AWS::Logs::LogGroup'))).toHaveLength(0);
        const on = synth(true);
        on.hasResourceProperties('AWS::Logs::LogGroup', { RetentionInDays: 3 });
    });

    it('lets the front door pass only clinic roles', () => {
        const json = JSON.stringify(synth(false).toJSON());
        expect(json).toContain('role/nd-hosted-test-clinic-*');
    });
});
