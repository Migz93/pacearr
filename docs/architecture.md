<!-- shared: structure — headings kept in sync across Migz93 self-hosted apps, content is app-specific -->

# Pacearr Architecture Overview

## What Pacearr Is

Pacearr is a single-purpose Plex and Sonarr companion app.

It does not request media and it does not add shows to Sonarr. Instead, it lists shows that already exist in Sonarr, lets the admin enroll selected shows, imports Plex/Tautulli viewing history, and changes Sonarr monitoring state based on where enabled Plex users actually are in a show.

## Core Model

- Sonarr is the source of truth for the available TV series and episode metadata.
- Plex is the default source of truth for playback history and live sessions.
- Tautulli is an optional additional history source.
- Pacearr is the source of truth for enrollment, normalised watch events, per-user rolling progress, expanded seasons, job state, and audit history.
- V1 supports one Sonarr instance.
- V1 supports one rolling mode: all-season pilots.

## Deployment Model

Pacearr runs as a single self-hosted container:

- Express backend and API
- React frontend
- background job scheduler
- Plex integration layer
- Sonarr integration layer
- optional Tautulli integration layer
- SQLite database
- log file output

Persistent data is stored in `/config`, which should be bind-mounted from `/opt/pacearr` on the host.

## Database Migrations

Pacearr uses SQLite `PRAGMA user_version` for schema migrations.

- Versioned migrations live in `src/server/db/migrations.ts`.
- `runMigrations(db)` runs on startup, applies any migration whose version is higher than the current `user_version`, and advances `user_version` after each successful migration.
- Each migration runs inside a transaction, so a failure should leave the database unchanged.

When changing the schema in the future:

1. Add a new migration entry with the next integer version, with a comment explaining what it does and why.
2. Write the schema change in that migration's `up(db)` function.
3. Do not edit older migrations that may already have shipped.
4. Keep default-setting seeding separate from schema migrations.

## Auth And Setup

- Authentication is Plex-owner based.
- The first successful Plex login becomes the stored owner account.
- Session IDs are random bearer tokens but SQLite stores only their SHA-256 hash; upgrading hashes existing rows without invalidating active cookies.
- Cookies are `HttpOnly`, `SameSite=Strict`, and add `Secure` for HTTPS requests. `trustProxy` must be enabled when TLS terminates at a reverse proxy; it is read when the server starts, so changing it requires a restart.
- OAuth popup login is available from the UI; manual token entry is retained as a fallback.
- Setup flow is currently lightweight:
  1. sign in with Plex
  2. save Plex server connection
  3. save Sonarr connection
  4. optionally save Tautulli connection
  5. discover users
  6. enroll shows from the Sonarr show list

The saved Plex owner and server tokens and the Sonarr and Tautulli API keys
use AES-256-GCM in SQLite. Each write uses a fresh nonce and authenticates
the credential's field and owner. A database-local key keeps SQLite restores
self-contained and is separate from the session cookie signing key. Pacearr
uses Plex sign-in and has no local password database. See
[credential backup and restore](deployment.md#credential-backup-and-restore).

## Major Subsystems

### Show enrollment

The Shows page reads the shared Sonarr library snapshot from SQLite and overlays Pacearr enrollment state from `rolling_shows`, so opening or searching the page does not wait on Sonarr. Its Refresh action starts the `sonarr-library-refresh` job, which owns routine whole-library fetching and caching of missing posters. `recommendation-refresh` separately recalculates recommendations from that snapshot on its own configurable schedule, at initial setup, or on demand; it does not repeat the whole-library fetch. History processing uses the snapshot, falling back to a direct fetch only before the first cache exists. Session processing also makes one direct fetch when an active session is absent from the cached snapshot.

Enrolling a show creates or updates one `rolling_shows` row keyed by Sonarr series id. Enrollment can apply the all-season-pilot baseline and run one full verified history reconciliation immediately to repair older unmatched source events and apply pending active progress. New-show triage coalesces that reconciliation after its automatic enrollment batch. When an enrollment needs a full history read, Pacearr stores a cleanup guard with the enrollment. The guard survives a restart and remains until a successful full reconciliation rebuilds viewer history.

Every Sonarr series can be opened at `/shows/:seriesId`, whether or not it is enrolled. The detail view shows current Sonarr monitoring, seasons and episodes, plus matched viewer progress. Unenrolled shows offer an Enroll action; enrolled shows offer Reset and Unenroll. In live mode, Unenroll restores any Pacearr-managed Plex artwork and re-monitors the Sonarr series, seasons, and episodes before removing Pacearr's enrollment and rolling-progress state. It does not search for or delete media, and requests a background recommendation refresh after completing.

The Recommendations page ranks un-enrolled shows by projected savings and displays 25 results at a time, with the current page stored in the URL. Administrators can persistently ignore candidates they do not intend to enroll and restore them through the “Show ignored” toggle.

Recommendation calculations are stored in `recommendation_cache` so page loads do not wait on Sonarr. The existing snapshot remains readable while the shared background refresh runs. The configured minimum projected savings (50 GB by default) and ignored state are applied when the cache is read, so those filters take effect without recalculating the snapshot. If one Sonarr series cannot be read during a refresh, Pacearr logs the failure and skips that series while continuing to calculate recommendations for the rest of the library. If every candidate fails during a refresh, Pacearr keeps the previous cached snapshot instead of replacing it with an empty result and logs the refresh failure distinctly from a normal empty result.

### Watch history import

Plex playback history is imported through `/status/sessions/history/all`. Tautulli history is imported through `get_history` when configured and enabled. Its separately scheduled `get_activity` episode polling records active playback under a distinct source, so it cannot advance the completed-history import cursor.

Imported rows are normalised into `watch_events`. Re-imports are idempotent by `(source, source_connection, source_event_id)`: Plex history keys and Tautulli reference IDs are only unique within one server, so each event records the server it came from (see [jobs-and-history.md](jobs-and-history.md#watch-events)).

### Live session monitoring

The `session-check` job polls Plex `/status/sessions`. The optional `tautulli-session-check` job polls Tautulli `get_activity` at a separately configurable interval (15 minutes by default). Episode sessions are normalised into the same watch-event path used by history import.

Live sessions are timestamped when Pacearr observes them (`get_activity` has no start time). Their `source_event_id` comes from `liveSessionEventId` in `src/server/integrations/live-session.ts`:

| Available | `source_event_id` |
|---|---|
| Plex `Session.id` / Tautulli `session_id` | `session:<id>:<ratingKey>` |
| Session key only | `key:<sessionKey>:<userId>:<ratingKey>:<UTC day>` |

Fallback-form outcomes: a playback spanning UTC midnight gets a second row, and a same-day replay by the same viewer on a recycled key is stored once. The extra midnight row is processed like the same watch reported by a second source.

Watching SxxE01 for an enrolled show expands that season.

### Sonarr orchestration

Pacearr uses Sonarr v3 API endpoints to:

- fetch series and episodes
- set series monitoring and `monitorNewItems`
- set season monitored flags
- set episode monitored flags
- trigger `EpisodeSearch`
- trigger `SeasonSearch`
- trigger `SeriesSearch` for eligible new arrivals
- delete episode files during cleanup/reset when enabled

Plex, Sonarr, and Tautulli base URLs must be credential-free HTTP(S) URLs without query strings or fragments. Their credentialed requests reject redirects and use a 15-second default timeout; the Sonarr library refresh uses a 60-second timeout for large libraries. These controls prevent client-side redirects from forwarding credentials to a different origin and bound stalled scheduled work. The configured endpoint itself remains trusted by the administrator.

### Automatic new-show triage

When enabled, the `new-show-triage` job polls Sonarr on a configurable interval
(default every five minutes) and acts only on series added after its activation
boundary. It searches smaller arrivals in full and enrolls larger arrivals onto
the pilot baseline, keeping any seasons requested on arrival (some, but not all,
real seasons monitored) expanded. With **Search newly monitored seasons** on, a season monitored later
on any unenrolled series is searched once as it becomes monitored. Completed
decisions and partial automatic enrollments are persisted independently of the
replaceable Sonarr cache, so retries resume only Pacearr-initiated work and
never alter a manual enrollment.

### Frontend

The React UI is intentionally compact:

- Dashboard
- Shows
- Users
- History
- Settings

It is designed as an operational admin surface rather than a public landing page.

## Important Invariants

- Dry-run mode defaults to enabled and blocks every Sonarr PUT, POST, and DELETE operation at the integration boundary.
- Pacearr never adds a series to Sonarr.
- Pacearr only manages shows explicitly enrolled in `rolling_shows`.
- New-show triage is disabled by default and never changes series that predate its activation boundary.
- Specials, season `0`, are ignored by rolling baseline and expansion logic.
- All-season-pilot baseline keeps E01 of every real season monitored and searches those pilot episodes.
- Expanded seasons are stored as a sorted unique season-number array. Each one's reason (`watched`, `finale`, `requested`, `manual`) is stored in `rolling_expanded_seasons` and cleared wherever the season stops being expanded.
- Duplicate imported watch events must not retrigger Sonarr actions.
- Disabled users do not trigger expansion and should not block cleanup.
- Destructive cleanup must be auditable through `history_events`.
- Excluded seasons and episodes are never monitored, searched, expanded, or deleted by Pacearr while excluded. Trimming an expanded season resets its episode exclusions first.
