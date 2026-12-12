import { Stack, type StackProps } from 'aws-cdk-lib';
import { Certificate, CertificateValidation, type ICertificate } from 'aws-cdk-lib/aws-certificatemanager';
import { HostedZone, type IHostedZone } from 'aws-cdk-lib/aws-route53';
import { CfnWebACL } from 'aws-cdk-lib/aws-wafv2';
import type { Construct } from 'constructs';

export interface CoreEdgeStackProps extends StackProps {
    zoneName: string;
    /** Import this zone instead of creating one (for example, a second stage in the same account). */
    hostedZoneId?: string;
    bridgeDomain: string;
    bookingDomain: string;
}

/**
 * us-east-1 half of Core: CloudFront only accepts certificates from
 * us-east-1, so the hosted zone and the DNS-validated certificates for the
 * bridge and booking domains live here.
 */
export class CoreEdgeStack extends Stack {
    readonly zone: IHostedZone;
    readonly bridgeCertificate: ICertificate;
    readonly bookingCertificate: ICertificate;
    /** WAF web ACLs for the bridge and booking distributions (CloudFront scope lives in us-east-1). */
    readonly bridgeWebAclArn: string;
    readonly bookingWebAclArn: string;

    constructor(scope: Construct, id: string, props: CoreEdgeStackProps) {
        super(scope, id, props);
        this.zone = props.hostedZoneId
            ? HostedZone.fromHostedZoneAttributes(this, 'Zone', { hostedZoneId: props.hostedZoneId, zoneName: props.zoneName })
            : new HostedZone(this, 'Zone', { zoneName: props.zoneName });
        this.bridgeCertificate = new Certificate(this, 'BridgeCertificate', {
            domainName: props.bridgeDomain,
            validation: CertificateValidation.fromDns(this.zone)
        });
        this.bookingCertificate = new Certificate(this, 'BookingCertificate', {
            domainName: props.bookingDomain,
            validation: CertificateValidation.fromDns(this.zone)
        });
        this.bridgeWebAclArn = webAcl(this, 'BridgeWebAcl', BRIDGE_RATE_RULES).attrArn;
        this.bookingWebAclArn = webAcl(this, 'BookingWebAcl', BOOKING_RATE_RULES).attrArn;
    }
}

/**
 * A per-IP rate rule: block an IP that sends more than `limit` requests
 * matching `paths` in 5 minutes. `paths` are URI prefixes; `except` turns
 * the match around (every path but these).
 */
export interface RateRule {
    name: string;
    limit: number;
    paths?: string[];
    except?: boolean;
}

// Paths the ABDM gateway and other HIPs call. They arrive from a few shared
// ABDM IPs on behalf of every clinic, so they get their own, high limit
// instead of the per-desktop one. ABDM does not resend a dropped callback.
const CALLBACK_PATHS = ['/api/v3/', '/hiu/data-push/'];

/**
 * Bridge (ABDM relay). Pairing is unauthenticated and writes to DynamoDB,
 * so it gets the tightest limit; the relay itself also allows 5 an hour per
 * IP. A paired desktop is held to 2 requests a second per device by the
 * relay, so 1,200 per 5 minutes (4 a second) per IP leaves room for a
 * clinic with two desktops behind one address. Callbacks get 100 a
 * second, the endpoint's own throttle.
 */
export const BRIDGE_RATE_RULES: RateRule[] = [
    { name: 'pairing-per-ip', limit: 20, paths: ['/pairing/'] },
    { name: 'desktop-per-ip', limit: 1200, paths: CALLBACK_PATHS, except: true },
    { name: 'callbacks-per-ip', limit: 30000, paths: CALLBACK_PATHS }
];

/**
 * Booking site. POST /api/book is public and its phone digest is only a
 * rate-limit key (cloud/booking/README.md), so 10 bookings per IP per 5
 * minutes; everything else (the static site and slot lists) 1,000.
 */
export const BOOKING_RATE_RULES: RateRule[] = [
    { name: 'book-per-ip', limit: 10, paths: ['/api/book'] },
    { name: 'site-per-ip', limit: 1000, paths: ['/api/book'], except: true }
];

function pathMatch(prefix: string): CfnWebACL.StatementProperty {
    return {
        byteMatchStatement: {
            fieldToMatch: { uriPath: {} },
            positionalConstraint: 'STARTS_WITH',
            searchString: prefix,
            textTransformations: [{ priority: 0, type: 'NONE' }]
        }
    };
}

function scope(rule: RateRule): CfnWebACL.StatementProperty | undefined {
    if (!rule.paths?.length) return undefined;
    const any: CfnWebACL.StatementProperty = rule.paths.length === 1
        ? pathMatch(rule.paths[0]!)
        : { orStatement: { statements: rule.paths.map(pathMatch) } };
    return rule.except ? { notStatement: { statement: any } } : any;
}

const visibility = (metricName: string): CfnWebACL.VisibilityConfigProperty => ({
    cloudWatchMetricsEnabled: true,
    metricName,
    sampledRequestsEnabled: true
});

/**
 * At most 5 rules and no rule groups, so the ACL fits CloudFront's Free
 * flat-rate plan, which then covers the WAF charges and does not bill
 * blocked traffic. Subscribing the distribution to the plan is a console
 * step (CloudFormation has no resource for it): see cloud/core/README.md.
 */
function webAcl(stack: Stack, id: string, rules: RateRule[]): CfnWebACL {
    if (rules.length > 5) throw new Error(`${id}: the Free flat-rate plan allows 5 WAF rules.`);
    return new CfnWebACL(stack, id, {
        scope: 'CLOUDFRONT',
        defaultAction: { allow: {} },
        visibilityConfig: visibility(`${stack.stackName}-${id}`),
        rules: rules.map((rule, priority) => {
            const scopeDownStatement = scope(rule);
            return {
                name: rule.name,
                priority,
                action: { block: {} },
                statement: {
                    rateBasedStatement: {
                        limit: rule.limit,
                        evaluationWindowSec: 300,
                        aggregateKeyType: 'IP',
                        ...(scopeDownStatement ? { scopeDownStatement } : {})
                    }
                },
                visibilityConfig: visibility(`${id}-${rule.name}`)
            };
        })
    });
}
