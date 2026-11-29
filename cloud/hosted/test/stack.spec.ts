import * as cdk from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { HostedStack } from '../infra/hosted-stack.js';

function synth(logs: boolean, options: { ephemeral?: boolean; clinics?: Array<{ id: string; name: string }> } = {}) {
    const dir = mkdtempSync(join(tmpdir(), 'frontdoor-'));
    writeFileSync(join(dir, 'index.js'), '');
    const imageDir = mkdtempSync(join(tmpdir(), 'image-'));
    writeFileSync(join(imageDir, 'Dockerfile'), 'FROM scratch\n');
    const app = new cdk.App();
    const stack = new HostedStack(app, 'Test', {
        env: { account: '111111111111', region: 'ap-south-1' }, stage: 'test', frontDoorDir: dir, imageDir, logs,
        ephemeral: options.ephemeral ?? true, clinics: options.clinics ?? []
    });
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

    it('gives each clinic its own kept bucket, a role named for the front door, and a row added once', () => {
        const t = synth(false, { ephemeral: false, clinics: [{ id: 'demo-clinic', name: 'Demo Clinic' }] });
        const buckets = t.findResources('AWS::S3::Bucket');
        const vault = Object.entries(buckets).find(([id]) => id.includes('Vault'))!;
        expect(vault[1].DeletionPolicy).toBe('Retain');
        t.hasResourceProperties('AWS::IAM::Role', { RoleName: 'nd-hosted-test-clinic-demo-clinic' });
        const json = JSON.stringify(t.toJSON());
        expect(json).toContain('attribute_not_exists(clinicId)');
        expect(json).toContain('/nalamdesk/hosted/test/clinics/demo-clinic/handoff');
        t.resourceCountIs('AWS::Lambda::MicrovmImage', 1);
    });

    it('gives the operator console its own role with no access to clinic data, and tells VMs about it', () => {
        const t = synth(false, { clinics: [{ id: 'demo-clinic', name: 'Demo Clinic' }] });
        const roles = t.findResources('AWS::IAM::Role', { Properties: { RoleName: 'nd-hosted-test-operator' } });
        const [roleId] = Object.keys(roles);
        expect(roleId).toBeDefined();
        const policies = Object.values(t.findResources('AWS::IAM::Policy'))
            .filter((p: any) => JSON.stringify(p.Properties.Roles).includes(roleId!));
        const actions = policies.flatMap((p: any) => p.Properties.PolicyDocument.Statement.flatMap((s: any) => [].concat(s.Action)));
        expect(actions.sort()).toEqual(['cloudformation:DescribeStacks', 'dynamodb:GetItem', 'lambda:CreateMicrovmAuthToken', 'lambda:GetMicrovm']);
        const json = JSON.stringify(t.toJSON());
        expect(json).toContain('HOSTED_OPERATOR_ROLE_ARN');
        t.hasOutput('OperatorRoleArn', {});
    });

    it('refuses a bad clinic id', () => {
        expect(() => synth(false, { clinics: [{ id: 'Bad_Id', name: 'x' }] })).toThrow(/invalid/);
    });
});
