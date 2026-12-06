# Hosted clinics

A small arm64 EC2 server in ap-south-1 that runs one `nalamdesk-server`
container per clinic behind Caddy, and the operator CLI that adds clinics and
issues join codes through Session Manager.

- `infra/`: the CDK stack (`NalamdeskClinics-<stage>`).
- `host/`: what runs on the server: `install.sh`, `nalamdesk-host` and the systemd units.
- `scripts/`: `npm run clinic -- <command>`.

Design, deploy and day-to-day commands:
[docs/architecture/clinic-hosting.md](../../docs/architecture/clinic-hosting.md).

```
npm ci
npm run typecheck && npm test
npx cdk deploy -c zoneName=<zone>
```
