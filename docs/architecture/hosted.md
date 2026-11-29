# Hosted NalamDesk (MicroVM per clinic)

Clinics can use NalamDesk in a browser with nothing to install. Each clinic
gets its own Lambda MicroVM running the regular `nalamdesk-server`, only
while someone is using it. The desktop app, self-installs and the
standalone server are unchanged: hosted mode is a separate entry point
(`desktop/src/server/hosted/main.ts`) that only the hosted image runs.

```
browser ── front door (Lambda Web Function) ──► clinic MicroVM ──► clinic S3 bucket
               │  serves the UI, boots, routes,        nalamdesk-server       snapshot + every save
               │  hands over                           on loopback + agent    (SQLCipher-encrypted)
               └─► directory (DynamoDB): which VM serves which clinic
```

## Durability: every save is in S3 before it is confirmed

The vault runs in WAL mode with automatic checkpoints off, so a save only
appends frames to `nalamdesk.db-wal`. After each API request the agent
uploads the new WAL bytes as the next segment of the current generation,
and only then sends the response. A generation starts from a snapshot taken
right after a `wal_checkpoint(TRUNCATE)`; it rolls over at 32 MB of WAL and
the newest two generations are kept. Restore = snapshot + segments
concatenated as the -wal file; SQLite replays frames up to the last commit.
Restore refuses a gap, and a handover restores to an exact position.

Saves made by background work (mailbox, booking sync) are shipped every
5 seconds. Everything uploaded is SQLCipher pages or wrapped key slots; the
vault key lives in Parameter Store (SecureString) and never in the bucket.

## Lifecycle

| Event | What happens |
| --- | --- |
| Sign-in page opens | The UI comes from the front door. The app's first hello carries `x-nalamdesk-wake: 1`, so a sleeping clinic starts booting while the person types. |
| Boot | The front door claims the directory row (conditional write), runs a MicroVM with the clinic's role, and holds requests up to 30 s. The VM restores from S3 (about a second for a small clinic) and opens the vault. |
| 5 minutes without a user request (`-c idleMinutes=N` changes it) | The agent stops the server, ships the last save and answers `CLINIC_ASLEEP`. The front door marks the row asleep and terminates the VM. Live streams, hello checks and token refreshes from an open tab don't count as activity and never wake a clinic. |
| 5 hours of uptime | The front door warms a standby VM (restored, not open). When a request arrives after a quiet gap (no request for 5 s, or at 6 hours regardless), it holds that request and any others, drains the old VM to its final position, promotes the standby to exactly that position, switches the row and stops the old VM. If the standby fails, the old VM resumes and the handover is retried 10 minutes later. MicroVMs' 8-hour limit stays as a backstop. |
| A VM crashes or disappears | The next request finds it gone and boots a fresh one from S3. Every confirmed save is there. |

Sessions, device tokens and the token signing key are in the vault, so
nobody signs in again after a boot or a handover.

Every VM resumes the same build-time memory snapshot. The snapshotted
process (`launcher`) only waits for the run hook, mixes the front door's
per-VM entropy into the kernel pool and starts the agent as a fresh
process, so no two VMs share random-number state.

## Running it

The **Deploy Hosted** workflow deploys the sandbox on every merge to master
that touches hosted code, and production when run by hand. It uses the same
GitHub OIDC role and environments as Deploy Cloud. One stack holds the
front door, the clinic MicroVM image and every clinic listed for the stage
in `cloud/hosted/clinics.json`.

To add a clinic, add `{ "id": "sunrise", "name": "Sunrise Clinic" }` under
the stage and merge. The stack gives the clinic its own bucket and role and
a directory row. Its first VM finds the bucket empty, makes the vault key
(a Parameter Store SecureString), runs `nalamdesk-server init`, uploads the
vault and writes the one-time sign-in details:

```
aws ssm get-parameter --with-decryption --name /nalamdesk/hosted/<stage>/clinics/<id>/handoff
```

That holds the admin password, the recovery code and a first join code
(24 hours) for the clinic's first browser. Admins issue join codes for
other browsers in the app. Hand it over and delete the parameter. The
workflow wakes each clinic after a deploy, so a new clinic is ready when it
finishes. Only a clinic that has never served may make a vault, and only
into an empty bucket; a bucket that holds a vault is always restored.

Removing a clinic from the list disables it and deletes its role; its
bucket is kept. Its key and handoff parameters are not managed by the
stack.

By hand (needs the desktop server and web UI built first):

```
(cd desktop && npm ci --ignore-scripts && npm run build:server && npm run build:web)
cd cloud/hosted && npm ci
npx cdk deploy -c stage=sandbox            # add -c hostedLogs=on for CloudWatch logs
# -c idleMinutes=1 and -c handoverMinutes=4 shorten the sleep and the 5-hour handover, for testing
```

A clinic's link is `<front door>/c/<clinic>`. With
`-c domain=clinics.example.in` (and DNS pointing there),
`<clinic>.clinics.example.in` names the clinic instead of the link's cookie.

Logs are off by default everywhere: the front door's role has no
CloudWatch permissions and MicroVMs run with logging disabled. Deploy with
`-c hostedLogs=on` to turn them on.

## Signing in and asking for a clinic

The front door's root page asks which clinic: the last part of the clinic's
link, `<front door>/c/<clinic>`. A known clinic is remembered in an
HttpOnly cookie and the app opens; an unknown one gets a "couldn't find"
note and the cookie is cleared. `/switch` forgets the clinic. These pages
are plain HTML forms with no scripts, under a strict Content-Security-Policy.

When the front door serves the app it adds
`<meta name="nalamdesk-clinic" content="<id>" data-name="<name>">`. The
app's sign-in page shows the clinic's name and a "Switch clinic" link, and
keeps each clinic's browser join under its own key
(`nalamdesk_device:<id>`), because every clinic shares one web address. A
self-hosted server has no tag and keeps the plain `nalamdesk_device` key,
so nothing changes there.

`/signup` asks for a clinic: clinic name, link name (suggested from the
name), contact name, email, phone, city and notes. A request is checked
(lengths, a link name that is free and not reserved, a hidden field that
bots fill in), limited to 5 an hour per address and 60 an hour in all, and
stored as `pending` in the `nalamdesk-hosted-<stage>-signups` table. The
front door can only add rows; it never creates AWS resources.

An operator reviews requests:

```
cd cloud/hosted
npm run signups -- list --stage sandbox
npm run signups -- approve --stage sandbox --request <requestId> [--clinic <id>]
npm run signups -- reject --stage sandbox --request <requestId>
```

Approving adds the clinic to `clinics.json`. Commit and deploy, read the
handoff parameter, and send the details to the contact.

## Operator console

On a self-hosted server, whoever runs the machine recovers a clinic with
`nalamdesk-server join-code` and `devices`: holding the server's key already
means holding the data, and the audit log names the OS account and machine
that ran the command. A hosted clinic has no shell, and the people running
the machine are us, so the same commands go through an operator console:

```
cd cloud/hosted
npm run console -- --stage sandbox --clinic demo-clinic --reason "Ticket 42" join-code [--name "Front desk"] [--minutes 60]
npm run console -- --stage sandbox --clinic demo-clinic --reason "Ticket 42" devices list
npm run console -- --stage sandbox --clinic demo-clinic --reason "Ticket 42" devices revoke <id>
```

- **Who may.** Sessions of the stage's `nd-hosted-<stage>-operator` role.
  Anyone in the account allowed to assume it can; the CLI assumes it in a
  session named after you. The role can read the clinic directory, find a
  clinic's VM and reach it. It has no S3 or Parameter Store access, so it
  can't read a vault, a key or a handoff.
- **How the VM knows.** The command carries a signed
  `sts:GetCallerIdentity` request, as in HashiCorp Vault's AWS IAM auth. The
  VM sends it to STS, which checks the signature and returns the caller's
  ARN. The VM accepts only sessions of the operator role it was started
  with. The signature covers the clinic and a hash of the command, and the
  command carries a nonce and a time, so a proof runs one command on one
  clinic, once, within five minutes. The front door's own secret is never
  used.
- **What it can do.** Issue a join code, list joined computers and revoke
  one. Nothing that reads patient data exists in the console.
- **Record.** Every command goes in the clinic's own audit log with the
  session, the ARN and the reason, and is in the bucket before the CLI gets
  its answer. CloudTrail also records the AssumeRole and auth-token calls.

A sleeping clinic is woken first. Check who is asking before you send a
join code, and send it only to the clinic's registered contact.

## Cost shape

Nothing runs while every clinic is asleep except S3 storage. A running
clinic is one MicroVM (billed while running) plus its share of the front
door's environments; saves cost one small S3 PUT each.

Every MicroVM runs with 4 GB and 2 vCPUs: the image's only size setting
is a minimum (`minimumMemoryInMiB: 1024`), and the service gives more.
Paid VM time is the minutes a clinic is used plus one idle wait after
each visit, so the 5-minute sleep matters more than the VM size. During
a handover two VMs run for the minutes the standby waits for a quiet gap.
