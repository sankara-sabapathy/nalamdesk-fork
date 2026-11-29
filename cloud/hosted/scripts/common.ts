import { CloudFormationClient, DescribeStacksCommand } from '@aws-sdk/client-cloudformation';

export const region = process.env['AWS_REGION'] ?? process.env['AWS_DEFAULT_REGION'] ?? 'ap-south-1';

export function arg(name: string, fallback?: string): string {
    const index = process.argv.indexOf(`--${name}`);
    const value = index >= 0 ? process.argv[index + 1] : process.env[`HOSTED_${name.toUpperCase().replace(/-/g, '_')}`];
    if (value) return value;
    if (fallback !== undefined) return fallback;
    throw new Error(`Pass --${name}.`);
}

export function hasFlag(name: string): boolean {
    return process.argv.includes(`--${name}`);
}

export interface StackOutputs {
    FrontDoorUrl: string;
    CodeBucketName: string;
    DirectoryTableName: string;
    ImageBuildRoleArn: string;
    ImageParameterName: string;
    ClinicRolePrefix: string;
}

export async function stackOutputs(stage: string): Promise<StackOutputs> {
    const res = await new CloudFormationClient({ region }).send(new DescribeStacksCommand({ StackName: `NalamDeskHosted-${stage}` }));
    const outputs: Record<string, string> = {};
    for (const output of res.Stacks?.[0]?.Outputs ?? []) if (output.OutputKey && output.OutputValue) outputs[output.OutputKey] = output.OutputValue;
    return outputs as unknown as StackOutputs;
}

export const imageName = (stage: string) => `nalamdesk-hosted-${stage}`;
export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
