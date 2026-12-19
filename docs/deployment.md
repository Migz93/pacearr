<!-- shared: structure — headings kept in sync across Migz93 self-hosted apps, content is app-specific -->

# Deployment

## Image And Container

| Thing | Value |
|---|---|
| Image name | `pacearr` |
| Container name | `pacearr` |
| Port | `9302` |
| Host data directory | `/opt/pacearr` |
| Container data directory | `/config` |

The image holds the built React client in `dist/client`, the compiled Express
server in `dist/server`, and production dependencies only. The server command is
`node dist/server/server/index.js`.

The image's `HEALTHCHECK` polls the unauthenticated `GET /api/health` on
`127.0.0.1:$PORT` every 30s (5s timeout, 30s start period, 3 retries) using
Node's built-in `fetch`, so `docker inspect --format '{{.State.Health.Status}}'
pacearr` reports `healthy` once the server is serving requests.

## Running It

See [Manual Smoke Test](../TESTING.md#manual-smoke-test) for candidate builds
and disposable checks, and [Live replacement and verification](../TESTING.md#live-replacement-and-verification)
for deployment and rollback. [AGENTS.md](../AGENTS.md) covers the host and
container conventions.

An explicit request to update or replace the live image authorizes stopping
and recreating the container with its existing startup and scheduled jobs.
Proceed without separate confirmation about manual jobs or schedule changes.
An idle window is not required; running jobs may be interrupted.

### Graceful shutdown

Pacearr handles SIGTERM and SIGINT by closing the HTTP listener, stopping
scheduled and manual job starts, and waiting for already accepted requests
and background work. Queued scheduler follow-ups are cancelled, and the persistent Plex playback
monitor is stopped so it cannot restart during shutdown. Rolling monitoring
reconciliation finishes its current show, skips the remaining shows and records
the interrupted run for retry after startup.
Once drained, it releases outbound HTTP connections, closes SQLite and ends logging, then exits with status 0.
If work cannot finish within 50 seconds, the process exits with status 1 without
closing SQLite underneath running work.

Use a Docker stop timeout of at least 60 seconds (`--stop-timeout 60` for
standalone containers, `stop_grace_period: 60s` for Compose). For an existing
container, `docker stop --timeout 60 pacearr` supplies the grace period for that
stop. A nonzero exit status indicates an incomplete shutdown.

## Persistent Data

Everything Pacearr keeps — config, SQLite database, artwork backups, image cache, logs — lives in `/config`,
bind-mounted from `/opt/pacearr` on the host. Keep it flat; don't add
subdirectories such as `config/` or `data/`. The only subdirectories are `logs/`,
`image-cache/` and `plex-artwork/`, which the app creates itself on startup — don't
create them by hand. Don't use named Docker volumes for this app; the user needs
host-visible files.

## Container User

The container starts as root, but the app process (PID 1) ends up as the
unprivileged `node` user. `docker-entrypoint.sh` gets it there:

1. Pins `PATH` to system directories, so nothing it runs as root can be shadowed
   by a binary from a writable mount.
2. Canonicalises `DATA_DIR` and refuses to start unless it resolves to exactly
   `/config`.
3. Repairs ownership of `/config` via `docker-ownership-repair.py` before the
   application starts. An entry it isn't allowed to chown (for example on NFS
   with root_squash, or a read-only mount) gets a warning and is skipped rather
   than stopping startup.
4. Checks, as `node`, that `/config` has write and search (`x`) permission,
   and refuses to start with an error naming the UID if it doesn't. On mounts
   where root can't chown, fix the ownership or permissions on the host.
5. Drops privileges with `gosu node` before `exec`ing the real `CMD`.

No host-side setup is needed. A brand-new empty bind mount (root-owned when
Docker creates it) is repaired on first start, and an existing mount from an
older root-run container is repaired on upgrade. `/app` stays root-owned, so
`node` can read but not write application code.

Steps 1–4 only run when the container starts as root. An unsupported non-root
launch (`docker run --user`) skips straight to `exec` with whatever `DATA_DIR`
and UID it was given, and none of the validation or repair applies.

**Known limitation — hard links.** An ownership repair can affect an inode
linked from elsewhere on the same host filesystem. Avoid placing hard links in
`/config`.

## Runtime Config

| Variable | Default | Purpose |
|---|---|---|
| `PORT` | `9302` | HTTP listen port |
| `DATA_DIR` | `/config` | Persistent config/database/log directory |
| `LOG_LEVEL` | `info` | Server log level |
| `TZ` | `UTC` | Container timezone |
| `BUILD_CHANNEL` | `custom` | Build metadata shown by the app |
| `COMMIT_SHA` | `local` | Build metadata shown by the app |

## Base Image Pinning

All stages inherit the same `base` stage, which pins `node:22-trixie-slim`
by digest and applies the Debian glibc security update. To refresh the Node
image, resolve the new digest and update the base stage's `FROM` line:

```bash
docker buildx imagetools inspect node:22-trixie-slim
```


## Credential backup and restore

Use a consistent SQLite snapshot, such as one produced by SQLite's backup API
or `VACUUM INTO`. For a filesystem copy, stop Pacearr and verify the WAL has
been checkpointed before copying the database. Copying the main file alone
while Pacearr is writing can miss committed changes. A consistent snapshot
contains both the encrypted credentials and their key and remains sensitive.
Restoring it requires no separate key file or environment variable.

Migration 30 encrypts stored integration credentials in one transaction.
SQLite secure-delete reduces plaintext remnants in pages rewritten during the
migration. Older WAL frames, filesystem snapshots and pre-upgrade backups
can still contain plaintext. Protect them under your normal retention policy.

A build that predates migration 30 cannot interpret the encrypted settings.
To roll back, stop Pacearr and restore a compatible pre-upgrade database before
starting the older build. This reverts changes made since that snapshot.
Restore a complete consistent snapshot if the key is missing. If a single
credential is unreadable, replace it from Settings. Sign in again if the Plex
account token is unreadable or has expired. If the saved Plex server token
stops working, select **Save Plex connection again** in Plex Settings.
Pacearr verifies the replacement token against the saved server before
updating the connection.
