# Operations

Use Node.js 24 LTS. One process must own a given WhatsApp auth directory at a time.
Do not run a terminal connector alongside the service, or run live tests against
the service's auth directory.

For first-time pairing, account selection, group discovery, and a first summary,
follow [Connect your own WhatsApp account](whatsapp-setup.md) before installing a service.

## macOS startup

Pair in the terminal first, verify the desired source allowlist, and stop with
Ctrl-C. Put required model credentials in the private `.env`, not just the terminal
environment. The LaunchAgent deliberately clears inherited environment variables.

```sh
npm run build
npm run service:print
npm run service:install
```

The installer writes a user LaunchAgent named `org.communitybrief.agent` with
absolute paths for the current checkout and Node binary. It starts at user login,
restarts after abnormal exits, and writes `data/service.stdout.log` and
`data/service.stderr.log`. The machine must remain powered on, awake, and logged in;
this is not an unattended system daemon that runs before FileVault unlock.

It also installs `org.communitybrief.watchdog`, an independent check every 60
seconds. It restarts an unexpectedly stopped service, including after a clean
exit, or a running service whose process heartbeat is at least two minutes old.
It first requests graceful shutdown and allows 20 seconds before forcing a hung
process to restart. The process heartbeat continues during offline cooldowns,
independently of WhatsApp connection status, so a live retry and a hung event
loop are distinguishable. It leaves active connection retries and revoked/replaced
sessions alone. Watchdog decisions go to private `data/watchdog.*.log` files.
Inspect its generated configuration with:

```sh
node ops/install-launch-agent.mjs --print-watchdog
```

Inspect status with Activity Monitor or a filtered launchctl report:

```sh
launchctl print "gui/$(id -u)/org.communitybrief.agent" | awk '/state =|pid =|runs =|last exit code/'
```

Avoid sharing an unfiltered launchctl dump: the user launchd domain can contain
unrelated inherited credentials. The app process itself starts with a clean environment.

Graceful stop and start:

```sh
launchctl bootout "gui/$(id -u)/org.communitybrief.watchdog"
launchctl kill SIGTERM "gui/$(id -u)/org.communitybrief.agent"
```

Unload the watchdog before an intentional stop, or it will restore the service.
To start again:

```sh
launchctl kickstart "gui/$(id -u)/org.communitybrief.agent"
launchctl bootstrap "gui/$(id -u)" "$HOME/Library/LaunchAgents/org.communitybrief.watchdog.plist"
```

Before moving the checkout, changing Node paths, or reinstalling, unload the agent:

```sh
launchctl bootout "gui/$(id -u)/org.communitybrief.agent"
```

Unload the watchdog first using the command above. For an older installation
without a watchdog, there is no watchdog job to unload.

Move the old `org.communitybrief.agent.plist` out of `Library/LaunchAgents` using
Finder, then run the installer from the new checkout under Node 24. Stop any older
service label before migrating; the installer does not discover or remove other agents.
Move both generated plists out of `Library/LaunchAgents` before reinstalling; the
installer refuses to overwrite either. Updating an installation predating the
watchdog requires reinstalling the generated agents; a source update alone does
not register a new LaunchAgent.

Installation restricts the existing `data` directory to owner access (`0700`) and
`.env` to `0600`. The service uses umask `0077` for newly created files. Apply
equivalent permissions to any database or auth directories configured outside
`data`; the installer does not change those locations.

## Health and recovery

`node dist/cli.js health --json` reports the latest captured timestamp, open coverage
gap, pending/running/dead jobs, and unsupported-envelope count. Check actual message
capture as well as process liveness. A zero backlog does not prove complete history.

It also reports `connection.status`, heartbeat age, `healthy`, and `requiresAction`.
For monitoring, use `node dist/cli.js health --json --require-connected`: it exits
nonzero unless a connected heartbeat is less than 90 seconds old. A database that
opens successfully is not sufficient for this check, and a healthy heartbeat does
not prove complete capture.

Network interruptions reconnect with exponential delays capped at 30 seconds.
An ambiguous HTTP/session status 500 reloads saved credentials and retries three
times, then continues at a 15-minute cooldown instead of silently exiting. Five
minutes of stable connection restores the short-retry budget. Startup/handshake
attempts are bounded to 30 seconds; a displayed pairing QR waits for user action.
Stale socket events cannot replace the active connection. Credential files are
never deleted as an automatic repair.

Waiting delivery jobs time out after 60 seconds and are deferred for a minute
without spending their ordinary failure budget, so a prolonged WhatsApp outage
does not permanently discard the cached edition. Provider, configuration, and
other failures still use the normal bounded failure/dead-job path. Recipient
lookups, metadata requests and sends are also time-bound; interruption during
those operations is deferred as a transport failure. Provider requests default
to a 60-second timeout. The single job drain periodically reclaims five-minute
stale leases after an unclean restart. Shutdown
cancels connection waiters before waiting for the worker to stop.

Explicit logout, forbidden access, multi-device mismatch, or a replaced connection
requires operator action and sets `connection.requiresAction=true`; the watchdog
does not create an authentication loop. Check Linked Devices on the phone and
preserve a private backup before replacing auth.
Never publish a QR or session file for troubleshooting.

## Backups and storage

Use encrypted storage. The app does not encrypt its database at rest. Restrict
access to `.env`, auth, databases, and logs. There is no automatic log rotation or
age-based retention: arrange these locally and stop the service before rotating
open log files.

Stop the connector before copying auth state. For SQLite WAL mode, use a consistent
backup rather than copying only the main database:

```sh
sqlite3 data/gravedigger.sqlite ".backup 'data/community-brief-backup.sqlite'"
```

Restore only while stopped. Deletion requests must also be considered when keeping
or restoring old backups. Never put backups or the data directory in a release archive.
