import { App } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import { describe, expect, it } from 'vitest';
import { ClinicsStack } from '../infra/clinics-stack.js';

function synth(host = 'a', extra: Partial<ConstructorParameters<typeof ClinicsStack>[2]> = {}) {
    const app = new App();
    const stack = new ClinicsStack(app, `Test-${host}`, {
        env: { account: '111111111111', region: 'ap-south-1' },
        stage: 'sandbox',
        zoneName: 'example.in',
        host,
        machineImage: ec2.MachineImage.genericLinux({ 'ap-south-1': 'ami-12345678' }),
        ...extra
    });
    return Template.fromStack(stack);
}

describe('ClinicsStack', () => {
    const template = synth();

    it('runs one small arm64 server with no NAT gateway or load balancer', () => {
        template.resourceCountIs('AWS::EC2::Instance', 1);
        template.hasResourceProperties('AWS::EC2::Instance', { InstanceType: 't4g.micro' });
        template.resourceCountIs('AWS::EC2::NatGateway', 0);
        template.resourceCountIs('AWS::ElasticLoadBalancingV2::LoadBalancer', 0);
        template.resourceCountIs('AWS::EC2::EIP', 1);
    });

    it('opens only HTTPS and HTTP, never SSH', () => {
        const groups = template.findResources('AWS::EC2::SecurityGroup');
        const ingress = Object.values(groups).flatMap((g: any) => g.Properties.SecurityGroupIngress ?? []);
        expect(ingress.map((rule: any) => rule.FromPort).sort()).toEqual([443, 80]);
    });

    it('keeps clinic data on its own encrypted volume with daily snapshots', () => {
        template.hasResourceProperties('AWS::EC2::Volume', {
            Encrypted: true,
            VolumeType: 'gp3',
            Size: 20,
            Tags: Match.arrayWith([{ Key: 'nalamdesk:snapshot', Value: 'nalamdesk-clinics-sandbox-a' }])
        });
        template.hasResource('AWS::EC2::Volume', { DeletionPolicy: 'Snapshot' });
        template.hasResourceProperties('AWS::DLM::LifecyclePolicy', {
            PolicyDetails: Match.objectLike({
                TargetTags: [{ Key: 'nalamdesk:snapshot', Value: 'nalamdesk-clinics-sandbox-a' }],
                Schedules: [Match.objectLike({ RetainRule: { Count: 7 } })]
            })
        });
        template.resourceCountIs('AWS::EC2::VolumeAttachment', 1);
    });

    it('lets the host read and add clinic keys only under its stage, and never delete them', () => {
        const policies = Object.values(template.findResources('AWS::IAM::Policy'));
        const statements = policies.flatMap((p: any) => p.Properties.PolicyDocument.Statement);
        const ssm = statements.filter((s: any) => [s.Action].flat().some((a: string) => a.startsWith('ssm:')));
        expect(ssm).toHaveLength(1);
        expect([ssm[0].Action].flat().sort()).toEqual(['ssm:GetParameter', 'ssm:PutParameter']);
        expect(JSON.stringify(ssm[0].Resource)).toContain('parameter/nalamdesk/sandbox/clinics/*');
        expect(JSON.stringify(statements)).not.toContain('ssm:DeleteParameter');
        template.hasResourceProperties('AWS::IAM::Role', {
            ManagedPolicyArns: Match.arrayWith([Match.objectLike({ 'Fn::Join': Match.arrayWith([Match.arrayWith([':iam::aws:policy/AmazonSSMManagedInstanceCore'])]) })])
        });
    });

    it('requires IMDSv2', () => {
        template.hasResourceProperties('AWS::EC2::LaunchTemplate', {
            LaunchTemplateData: { MetadataOptions: { HttpTokens: 'required' } }
        });
    });

    it('keeps settings out of the user data, so a script or version change never restarts the server', () => {
        const instance = Object.values(template.findResources('AWS::EC2::Instance'))[0] as any;
        const userData = JSON.stringify(instance.Properties.UserData);
        expect(userData).toContain('install.sh');
        expect(userData).not.toContain('SERVER_IMAGE');
        expect(JSON.stringify(synth('a', { serverVersion: 'v9.9.9' }).findResources('AWS::EC2::Instance'))).toContain(userData.slice(1, -1).slice(0, 40));
    });

    it('points *.clinics-sandbox.<zone> at the first host', () => {
        template.hasResourceProperties('AWS::Route53::RecordSet', { Name: '*.clinics-sandbox.example.in.', Type: 'A' });
        synth('b').resourceCountIs('AWS::Route53::RecordSet', 0);
    });

    it('takes a bigger instance when asked', () => {
        synth('a', { instanceType: 't4g.small' }).hasResourceProperties('AWS::EC2::Instance', { InstanceType: 't4g.small' });
    });

    it('rejects a host name that would not make a safe tag or stack name', () => {
        expect(() => synth('B-1')).toThrow(/host must be/);
    });
});
