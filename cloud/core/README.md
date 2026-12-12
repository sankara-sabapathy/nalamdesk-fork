# Core stacks

Shared NalamDesk cloud resources (issue #153), used by the relay (`cloud/relay`) and the
booking stack (#156). Two CDK stacks per stage:

| Stack | Region | Resources |
| --- | --- | --- |
| `NalamdeskCoreEdge-<stage>` | us-east-1 | Route 53 hosted zone (or an imported one) and DNS-validated ACM certificates for the bridge and booking domains (CloudFront only accepts us-east-1 certificates) |
| `NalamdeskCore-<stage>` | ap-south-1 | DynamoDB tables for devices (indexes by HIP ID and data push token, point-in-time recovery, retained), pairing requests (24-hour TTL), nonces (5-minute TTL) and clinic IDs (one per HFR ID, retained); Cognito user pool for the ops console with TOTP MFA required, no self sign-up, an `ops` group, a public PKCE app client and a managed login domain (`nalamdesk-ops-<stage>`, or `-c opsDomainPrefix=...`); versioned SSE-S3 code bucket that Lambda can read; the 48-hour mailbox (#155): a table keyed by clinic and item with TTL, and a private bucket for large items with a 2-day lifecycle rule; the IoT Core device policy for the doorbell (connect as its own thing, receive only its clinic's topic, no publish), the IoT data endpoint, a presence table fed by IoT lifecycle events, and an alarm on refused IoT connections that emails the budget address; $10 monthly AWS Budget with email alerts; Parameter Store entries under `/nalamdesk/<stage>/core/` naming all of the above |

```sh
npm install
npm test
npx cdk bootstrap aws://<account>/ap-south-1 aws://<account>/us-east-1
npm run deploy -- -c zoneName=<zone> -c budgetEmail=<address> [-c stage=production] [-c hostedZoneId=<id>]
```

If the zone is created here, point the domain's NS records at it before the certificates
can validate. The parameter names are mirrored in `cloud/relay/infra/contract.ts` and
`cloud/booking/infra/lib/contract.ts`. Confirm the alarm's SNS email subscription after the first deploy.

## WAF and the CloudFront flat-rate plan

`CoreEdgeStack` creates two CloudFront-scope WAF web ACLs in us-east-1, one for the ABDM bridge and one for the booking site, made only of per-IP rate rules (`BRIDGE_RATE_RULES` and `BOOKING_RATE_RULES` in `lib/edge-stack.ts`). It publishes their ARNs as `bridge-web-acl-arn` and `booking-web-acl-arn`, and the relay and booking stacks attach them to their distributions. Deploy Core before relay and booking.

On pay-as-you-go pricing, each web ACL costs about USD 5 a month plus USD 1 per rule and USD 0.60 per million requests. CloudFront's Free flat-rate plan (USD 0, 1M requests and 100 GB a month) covers those charges, and blocked attacks and requests that WAF blocks don't count against it. CloudFormation has no resource for the plan, so after the first deploy, for each distribution: open the CloudFront console, choose the distribution, then **Manage plan**, and pick **Free**. The ACLs keep to the plan's limits: at most 5 rules each, and no rule groups.
