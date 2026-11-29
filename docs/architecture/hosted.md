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

```
cd cloud/hosted && npm ci
(cd ../../desktop && npm ci && npm run build:web)
npx cdk deploy -c stage=sandbox            # add -c hostedLogs=on for CloudWatch logs
# -c idleMinutes=1 and -c handoverMinutes=4 shorten the sleep and the 5-hour handover, for testing
npm run build-image -- --stage sandbox     # builds and publishes the MicroVM image
npm run create-clinic -- --stage sandbox --clinic sunrise --name "Sunrise Clinic"
npm run delete-clinic -- --stage sandbox --clinic sunrise --yes
```

`create-clinic` prints the clinic's link (`<front door>/c/<clinic>`), the
admin password, the recovery code and a first join code for the clinic's
first browser. Admins issue join codes for other browsers in the app.
With `-c domain=clinics.example.in` (and DNS pointing there),
`<clinic>.clinics.example.in` names the clinic instead of the link's cookie.

Logs are off by default everywhere: the front door's role has no
CloudWatch permissions and MicroVMs run with logging disabled. Deploy with
`-c hostedLogs=on` (and build the image with `--logs`) to turn them on.

## Cost shape

Nothing runs while every clinic is asleep except S3 storage. A running
clinic is one MicroVM (billed while running) plus its share of the front
door's environments; saves cost one small S3 PUT each.
