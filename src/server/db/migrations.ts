import crypto from "node:crypto";
import type Database from "better-sqlite3";
import { createCredentialKey, credentialFields, encryptCredential, CredentialStorageError, type CredentialSetting } from "../security/credentials.js";
import type { Logger } from "../logger.js";
import { plexHistoryConnection, tautulliHistoryConnection } from "../history-sync.js";

interface Migration {
  version: number;
  up(db: Database.Database): void;
}

const migrations: Migration[] = [
  {
    version: 1,
    up(db) {
      db.exec(`
        CREATE TABLE settings (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE users (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          plex_user_id TEXT NOT NULL UNIQUE,
          plex_account_id TEXT,
          tautulli_user_id TEXT,
          username TEXT NOT NULL,
          display_name TEXT NOT NULL,
          avatar_url TEXT,
          enabled INTEGER NOT NULL DEFAULT 1,
          last_seen_at TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE rolling_shows (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          sonarr_series_id INTEGER NOT NULL UNIQUE,
          title TEXT NOT NULL,
          tvdb_id INTEGER,
          imdb_id TEXT,
          year INTEGER,
          expanded_seasons TEXT NOT NULL DEFAULT '[]',
          last_activity_at TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE rolling_show_users (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          rolling_show_id INTEGER NOT NULL,
          user_id INTEGER NOT NULL,
          last_watched_season INTEGER NOT NULL,
          last_watched_episode INTEGER NOT NULL,
          last_watched_at TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          UNIQUE(rolling_show_id, user_id),
          FOREIGN KEY (rolling_show_id) REFERENCES rolling_shows(id) ON DELETE CASCADE,
          FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
        );

        CREATE TABLE watch_events (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          source TEXT NOT NULL CHECK(source IN ('plex-history', 'plex-session', 'tautulli')),
          source_event_id TEXT NOT NULL,
          user_id INTEGER,
          plex_account_id TEXT,
          username TEXT,
          sonarr_series_id INTEGER,
          show_title TEXT NOT NULL,
          season_number INTEGER NOT NULL,
          episode_number INTEGER NOT NULL,
          watched_at TEXT NOT NULL,
          raw_payload TEXT NOT NULL,
          created_at TEXT NOT NULL,
          UNIQUE(source, source_event_id),
          FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE SET NULL
        );

        CREATE TABLE history_events (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          level TEXT NOT NULL CHECK(level IN ('info', 'warn', 'error')),
          action TEXT NOT NULL,
          title TEXT NOT NULL,
          details TEXT NOT NULL,
          created_at TEXT NOT NULL
        );

        CREATE TABLE job_run_state (
          job_id TEXT PRIMARY KEY,
          last_run_at TEXT,
          last_run_status TEXT,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE sessions (
          id TEXT PRIMARY KEY,
          plex_id TEXT NOT NULL,
          expires_at TEXT NOT NULL,
          created_at TEXT NOT NULL
        );

        CREATE INDEX idx_users_account_id ON users(plex_account_id);
        CREATE INDEX idx_rolling_shows_title ON rolling_shows(title);
        CREATE INDEX idx_watch_events_user ON watch_events(user_id);
        CREATE INDEX idx_watch_events_show ON watch_events(sonarr_series_id);
        CREATE INDEX idx_history_events_created ON history_events(created_at);
      `);
    },
  },
  {
    version: 2,
    up(db) {
      db.exec(`
        CREATE TABLE ignored_recommendations (
          sonarr_series_id INTEGER PRIMARY KEY,
          title TEXT NOT NULL,
          created_at TEXT NOT NULL
        );
      `);
    },
  },
  {
    version: 3,
    up(db) {
      db.exec(`
        CREATE TABLE recommendation_cache (
          id INTEGER PRIMARY KEY CHECK(id = 1),
          candidates TEXT NOT NULL,
          generated_at TEXT NOT NULL
        );
      `);
    },
  },
  {
    version: 4,
    up(db) {
      db.exec(`
        CREATE TABLE sonarr_library_cache (
          id INTEGER PRIMARY KEY CHECK(id = 1),
          series TEXT NOT NULL,
          generated_at TEXT NOT NULL
        );
      `);
    },
  },
  {
    version: 5,
    up(db) {
      db.exec(`
        CREATE TABLE reclaimed_storage_events (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          rolling_show_id INTEGER,
          sonarr_series_id INTEGER NOT NULL,
          show_title TEXT NOT NULL,
          action TEXT NOT NULL,
          season_number INTEGER,
          file_count INTEGER NOT NULL,
          bytes_reclaimed INTEGER NOT NULL,
          created_at TEXT NOT NULL,
          FOREIGN KEY (rolling_show_id) REFERENCES rolling_shows(id) ON DELETE SET NULL
        );
        CREATE INDEX idx_reclaimed_storage_events_created ON reclaimed_storage_events(created_at);
        CREATE INDEX idx_reclaimed_storage_events_series ON reclaimed_storage_events(sonarr_series_id);
      `);
    },
  },
  {
    version: 6,
    up(db) {
      db.exec(`
        CREATE TABLE plex_artwork (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          rolling_show_id INTEGER NOT NULL,
          plex_show_rating_key TEXT NOT NULL,
          plex_season_rating_key TEXT NOT NULL,
          season_number INTEGER NOT NULL,
          original_poster_path TEXT NOT NULL,
          overlay_poster_path TEXT NOT NULL,
          overlay_applied INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          UNIQUE(rolling_show_id, plex_season_rating_key),
          FOREIGN KEY (rolling_show_id) REFERENCES rolling_shows(id) ON DELETE CASCADE
        );
        CREATE INDEX idx_plex_artwork_rolling_show ON plex_artwork(rolling_show_id);
      `);
    },
  },
  {
    version: 7,
    up(db) {
      db.exec("ALTER TABLE plex_artwork ADD COLUMN item_type TEXT NOT NULL DEFAULT 'season'");
    },
  },
  {
    version: 8,
    up(db) {
      db.exec("ALTER TABLE plex_artwork ADD COLUMN render_version INTEGER NOT NULL DEFAULT 1");
    },
  },
  {
    version: 9,
    up(db) {
      db.exec("ALTER TABLE plex_artwork ADD COLUMN overlay_sha256 TEXT NOT NULL DEFAULT ''");
    },
  },
  {
    version: 10,
    up(db) {
      db.exec("ALTER TABLE plex_artwork ADD COLUMN overlay_thumb TEXT NOT NULL DEFAULT ''");
    },
  },
  {
    version: 11,
    up(db) {
      db.exec(`
        CREATE TABLE rolling_season_inactivity (
          rolling_show_id INTEGER NOT NULL,
          season_number INTEGER NOT NULL,
          inactive_since TEXT NOT NULL,
          PRIMARY KEY (rolling_show_id, season_number),
          FOREIGN KEY (rolling_show_id) REFERENCES rolling_shows(id) ON DELETE CASCADE
        );
        CREATE INDEX idx_rolling_season_inactivity_show ON rolling_season_inactivity(rolling_show_id);
      `);
    },
  },
  {
    version: 12,
    up(db) {
      db.exec(`
        CREATE TABLE rolling_prefetched_episodes (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          rolling_show_id INTEGER NOT NULL,
          user_id INTEGER NOT NULL,
          season_number INTEGER NOT NULL,
          episode_number INTEGER NOT NULL,
          triggered_at TEXT NOT NULL,
          created_at TEXT NOT NULL,
          UNIQUE(rolling_show_id, season_number, episode_number),
          FOREIGN KEY (rolling_show_id) REFERENCES rolling_shows(id) ON DELETE CASCADE,
          FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
        );
        CREATE INDEX idx_rolling_prefetched_episodes_show ON rolling_prefetched_episodes(rolling_show_id);
      `);
    },
  },
  {
    // Two indexes for the same watch_events window-function shape, covering it in both
    // directions: listLatestUserProgressForSeries(Batch) leads with sonarr_series_id (the
    // Dashboard and Shows-page queries fixed in #59 — measured on a 932-show library /
    // ~96k watch_events, this took the Shows-page progress query from ~150ms to ~8ms).
    // listLatestWatchProgressForUser leads with user_id instead, for the rarer path that
    // runs during Plex user discovery. Both let SQLite resolve the most recent watch event
    // directly from the index instead of sorting matching rows in a temp b-tree.
    version: 13,
    up(db) {
      db.exec(`
        CREATE INDEX idx_watch_events_series_user_watched
        ON watch_events(sonarr_series_id, user_id, watched_at DESC, id DESC);
        CREATE INDEX idx_watch_events_user_series_watched
        ON watch_events(user_id, sonarr_series_id, watched_at DESC, id DESC);
      `);
    },
  },
  {
    // Session IDs are bearer credentials. Hashing existing rows during the migration
    // preserves valid logins while ensuring a database read cannot be replayed as one.
    version: 14,
    up(db) {
      const sessions = db.prepare("SELECT id FROM sessions").all() as Array<{ id: string }>;
      const update = db.prepare("UPDATE sessions SET id = ? WHERE id = ?");
      for (const { id } of sessions) update.run(crypto.createHash("sha256").update(id).digest("hex"), id);
    },
  },
  {
    // Keep completed automatic decisions separate from the replaceable Sonarr library
    // cache, so a restart never repeats a search or baseline for the same arrival.
    version: 15,
    up(db) {
      db.exec(`
        CREATE TABLE new_show_triage (
          sonarr_series_id INTEGER PRIMARY KEY,
          title TEXT NOT NULL,
          added_at TEXT,
          decision TEXT NOT NULL CHECK(decision IN ('baseline', 'enroll', 'search')),
          completed_at TEXT NOT NULL
        );
      `);
    },
  },
  {
    // An automatic enrollment can fail after creating its rolling-show row. Persist
    // that its subsequent mutation phase was Pacearr-initiated so retries never
    // mistake a manual enrollment for incomplete automatic work and apply the pilot
    // baseline to it.
    version: 16,
    up(db) {
      db.exec(`
        CREATE TABLE new_show_triage_pending_enrollments (
          sonarr_series_id INTEGER PRIMARY KEY,
          title TEXT NOT NULL,
          added_at TEXT,
          started_at TEXT NOT NULL
        );
      `);
    },
  },
  {
    // A Tautulli identity may belong to only one Plex user. NULL remains valid for
    // every user until an administrator explicitly maps the identity.
    version: 17,
    up(db) {
      // This migration has not reached a tagged release. Preserve the earliest user ID
      // for each identity so an imported duplicate cannot block the uniqueness invariant.
      // Do not move watch events or rolling progress between the duplicate Plex users:
      // the bad mapping gives no evidence that either user's historical activity belongs
      // to the other. Clearing only the later stable-ID mapping preserves that history
      // and lets an administrator correct the ambiguous identity deliberately.
      db.exec(`
        UPDATE users
        SET tautulli_user_id = NULL
        WHERE tautulli_user_id IS NOT NULL
          AND id NOT IN (
            SELECT MIN(id) FROM users
            WHERE tautulli_user_id IS NOT NULL
            GROUP BY tautulli_user_id
          );
        CREATE UNIQUE INDEX idx_users_tautulli_user_id ON users(tautulli_user_id) WHERE tautulli_user_id IS NOT NULL;
      `);
    },
  },
  {
    // Preserve the Tautulli username separately from its stable ID so it can be
    // shown and manually corrected in the Pacearr user editor.
    version: 18,
    up(db) {
      db.exec("ALTER TABLE users ADD COLUMN tautulli_username TEXT;");
    },
  },
  {
    // Existing matched Tautulli history already contains the username Pacearr used,
    // so expose it in the user editor without requiring another import first.
    version: 19,
    up(db) {
      db.exec(`
        UPDATE users
        SET tautulli_username = (
          SELECT username FROM watch_events
          WHERE source = 'tautulli' AND user_id = users.id AND username IS NOT NULL AND trim(username) <> ''
          ORDER BY watched_at DESC, id DESC LIMIT 1
        )
        WHERE tautulli_username IS NULL OR trim(tautulli_username) = '';
      `);
    },
  },
  {
    // Migration 19 shipped before managed-user history used Tautulli's friendly
    // name as a fallback. Re-run the corrected blank-only backfill for upgrades.
    version: 20,
    up(db) {
      db.exec(`
        UPDATE users
        SET tautulli_username = (
          SELECT COALESCE(NULLIF(trim(username), ''), NULLIF(trim(json_extract(raw_payload, '$.user')), ''))
          FROM watch_events
          WHERE source = 'tautulli' AND user_id = users.id
            AND COALESCE(NULLIF(trim(username), ''), NULLIF(trim(json_extract(raw_payload, '$.user')), '')) IS NOT NULL
          ORDER BY watched_at DESC, id DESC LIMIT 1
        )
        WHERE tautulli_username IS NULL OR trim(tautulli_username) = '';
      `);
    },
  },
  {
    // History sources retain their own identity evidence. A verified Plex lookup must
    // never become evidence for a Tautulli event (or vice versa).
    version: 21,
    up(db) {
      db.exec(`
        CREATE TABLE source_identity_cache (
          source TEXT NOT NULL CHECK(source IN ('plex', 'tautulli')),
          identity_key TEXT NOT NULL,
          status TEXT NOT NULL CHECK(status IN ('resolved', 'missing', 'ambiguous')),
          tvdb_id INTEGER,
          imdb_id TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          PRIMARY KEY (source, identity_key)
        );
      `);
    },
  },
  {
    // Completed Tautulli history and polled activity must have distinct sources: the
    // incremental-history cursor reads only the former, so a near-live activity row
    // cannot skip a completed play that Tautulli has not indexed yet.
    version: 22,
    up(db) {
      db.exec(`
        CREATE TABLE watch_events_next (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          source TEXT NOT NULL CHECK(source IN ('plex-history', 'plex-session', 'tautulli', 'tautulli-session')),
          source_event_id TEXT NOT NULL,
          user_id INTEGER,
          plex_account_id TEXT,
          username TEXT,
          sonarr_series_id INTEGER,
          show_title TEXT NOT NULL,
          season_number INTEGER NOT NULL,
          episode_number INTEGER NOT NULL,
          watched_at TEXT NOT NULL,
          raw_payload TEXT NOT NULL,
          created_at TEXT NOT NULL,
          UNIQUE(source, source_event_id),
          FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE SET NULL
        );
        INSERT INTO watch_events_next
          SELECT id, source, source_event_id, user_id, plex_account_id, username, sonarr_series_id, show_title, season_number, episode_number, watched_at, raw_payload, created_at
          FROM watch_events;
        DROP TABLE watch_events;
        ALTER TABLE watch_events_next RENAME TO watch_events;
        CREATE INDEX idx_watch_events_user ON watch_events(user_id);
        CREATE INDEX idx_watch_events_show ON watch_events(sonarr_series_id);
        CREATE INDEX idx_watch_events_series_user_watched
          ON watch_events(sonarr_series_id, user_id, watched_at DESC, id DESC);
        CREATE INDEX idx_watch_events_user_series_watched
          ON watch_events(user_id, sonarr_series_id, watched_at DESC, id DESC);
      `);
    },
  },
  {
    // History cursors record the server they came from, so a changed server is read
    // in full rather than resumed from another server's cursor. Stamp cursors saved
    // before that with the server configured at upgrade, which is the server they
    // came from; a cursor left unstamped is then read in full.
    version: 23,
    up(db) {
      const read = <T>(key: string): T | null => {
        const row = db.prepare("SELECT value FROM settings WHERE key = ?").get(key) as { value: string } | undefined;
        if (!row) return null;
        try { return JSON.parse(row.value) as T; } catch { return null; }
      };
      type Cursor = { connection?: string } | undefined;
      const sync = read<{ plex?: Cursor; tautulli?: Cursor }>("historySync");
      if (!sync) return;
      const plex = read<{ serverUrl?: string; machineIdentifier?: string }>("plex");
      const tautulli = read<{ baseUrl?: string }>("tautulli");
      if (sync.plex && sync.plex.connection === undefined && plex?.serverUrl) {
        sync.plex.connection = plexHistoryConnection({ serverUrl: plex.serverUrl, machineIdentifier: plex.machineIdentifier });
      }
      if (sync.tautulli && sync.tautulli.connection === undefined && tautulli?.baseUrl) {
        sync.tautulli.connection = tautulliHistoryConnection({ baseUrl: tautulli.baseUrl });
      }
      db.prepare("UPDATE settings SET value = ?, updated_at = ? WHERE key = 'historySync'").run(JSON.stringify(sync), new Date().toISOString());
    },
  },
  {
    // Seasons and individual episodes an administrator has permanently excluded from
    // rolling management, for example seasons that cannot be sourced. They belong to
    // the enrolment, so unenrolling removes them.
    version: 24,
    up(db) {
      db.exec(`
        CREATE TABLE rolling_excluded_seasons (
          rolling_show_id INTEGER NOT NULL,
          season_number INTEGER NOT NULL,
          excluded_at TEXT NOT NULL,
          PRIMARY KEY (rolling_show_id, season_number),
          FOREIGN KEY (rolling_show_id) REFERENCES rolling_shows(id) ON DELETE CASCADE
        );
        CREATE TABLE rolling_excluded_episodes (
          rolling_show_id INTEGER NOT NULL,
          season_number INTEGER NOT NULL,
          episode_number INTEGER NOT NULL,
          excluded_at TEXT NOT NULL,
          PRIMARY KEY (rolling_show_id, season_number, episode_number),
          FOREIGN KEY (rolling_show_id) REFERENCES rolling_shows(id) ON DELETE CASCADE
        );
      `);
    },
  },
  {
    // A show is never both enrolled and ignored: enrolment now clears the ignore record.
    // Remove the overlaps that earlier versions allowed.
    version: 25,
    up(db) {
      db.exec("DELETE FROM ignored_recommendations WHERE sonarr_series_id IN (SELECT sonarr_series_id FROM rolling_shows)");
    },
  },
  {
    // Pacearr mirrors enrolments and ignores onto Sonarr series as tags. A tag removal
    // that could not be sent (Sonarr unreachable, or dry run) is kept here and retried,
    // so a stale tag cannot survive to be imported back later.
    // A show re-adopted from its tag has no viewer progress until a full history read
    // completes; awaiting_history_since keeps cleanup off it until then.
    version: 26,
    up(db) {
      db.exec(`
        ALTER TABLE rolling_shows ADD COLUMN awaiting_history_since TEXT;
        CREATE TABLE sonarr_tag_removals (
          sonarr_series_id INTEGER NOT NULL,
          tag TEXT NOT NULL CHECK (tag IN ('enrolled', 'ignored')),
          queued_at TEXT NOT NULL,
          PRIMARY KEY (sonarr_series_id, tag)
        );
      `);
    },
  },
  {
    // Plex history keys and Tautulli reference IDs are only unique within one server, so
    // a watch event's identity now includes the connection it came from. Otherwise a new
    // server's event that reused an old server's ID was dropped as a duplicate. Which
    // server an existing row came from is unknown: the one configured now may have
    // replaced it. So existing rows are stamped with the configured URL fallback, never a
    // stable ID, and the Plex cursor is restamped to match. The first import that resolves
    // a stable ID therefore reads that source in full (while none is reported, the URL is
    // the connection and its cursor resumes). insertWatchEvent moves a row to the stable
    // ID only when that read reports the same watch; any other row stays under the URL.
    version: 27,
    up(db) {
      const read = <T>(key: string): T | null => {
        const row = db.prepare("SELECT value FROM settings WHERE key = ?").get(key) as { value: string } | undefined;
        if (!row) return null;
        try { return JSON.parse(row.value) as T; } catch { return null; }
      };
      // A hand-edited setting can hold any JSON; binding a non-string would throw and block
      // startup, so it counts as missing, like an unconfigured source.
      const text = (value: unknown) => typeof value === "string" ? value : "";
      const plex = read<{ serverUrl?: unknown; machineIdentifier?: unknown }>("plex");
      const tautulli = read<{ baseUrl?: unknown }>("tautulli");
      const plexUrl = text(plex?.serverUrl);
      const tautulliUrl = text(tautulli?.baseUrl);
      // Migration 23 stamped the Plex cursor with the machine identifier, which would resume
      // it and skip the full read. A Tautulli cursor already holds the URL.
      const sync = read<{ plex?: unknown }>("historySync");
      if (plexUrl && sync?.plex && typeof sync.plex === "object") {
        const cursor = sync.plex as { connection?: unknown };
        if (cursor.connection === plexHistoryConnection({ serverUrl: plexUrl, machineIdentifier: text(plex?.machineIdentifier) })) {
          cursor.connection = plexUrl;
          db.prepare("UPDATE settings SET value = ?, updated_at = ? WHERE key = 'historySync'").run(JSON.stringify(sync), new Date().toISOString());
        }
      }
      db.exec(`
        CREATE TABLE watch_events_next (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          source TEXT NOT NULL CHECK(source IN ('plex-history', 'plex-session', 'tautulli', 'tautulli-session')),
          source_connection TEXT NOT NULL,
          source_event_id TEXT NOT NULL,
          user_id INTEGER,
          plex_account_id TEXT,
          username TEXT,
          sonarr_series_id INTEGER,
          show_title TEXT NOT NULL,
          season_number INTEGER NOT NULL,
          episode_number INTEGER NOT NULL,
          watched_at TEXT NOT NULL,
          raw_payload TEXT NOT NULL,
          created_at TEXT NOT NULL,
          UNIQUE(source, source_connection, source_event_id),
          FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE SET NULL
        );
      `);
      db.prepare(`
        INSERT INTO watch_events_next
          SELECT id, source,
            CASE WHEN source IN ('plex-history', 'plex-session') THEN ? ELSE ? END,
            source_event_id, user_id, plex_account_id, username, sonarr_series_id, show_title, season_number, episode_number, watched_at, raw_payload, created_at
          FROM watch_events
      `).run(plexUrl, tautulliUrl);
      db.exec(`
        DROP TABLE watch_events;
        ALTER TABLE watch_events_next RENAME TO watch_events;
        CREATE INDEX idx_watch_events_user ON watch_events(user_id);
        CREATE INDEX idx_watch_events_show ON watch_events(sonarr_series_id);
        CREATE INDEX idx_watch_events_series_user_watched
          ON watch_events(sonarr_series_id, user_id, watched_at DESC, id DESC);
        CREATE INDEX idx_watch_events_user_series_watched
          ON watch_events(user_id, sonarr_series_id, watched_at DESC, id DESC);
      `);
    },
  },
  {
    // A series triaged for a full search only had the seasons monitored at that moment
    // searched; a season requested later (monitored by Seerr with search on add off) was
    // never searched. searched_seasons holds the monitored seasons already searched, so
    // the triage poll can search a season once it becomes monitored. NULL means "not yet
    // known": the next poll records the currently monitored seasons without searching,
    // which is how rows triaged before this migration start.
    version: 28,
    up(db) {
      db.exec("ALTER TABLE new_show_triage ADD COLUMN searched_seasons TEXT");
    },
  },
  {
    // Why each expanded season was expanded, so the show page can explain seasons with no
    // viewer behind them (a Seerr request kept at enrolment, or the Expand button).
    // rolling_shows.expanded_seasons stays the record of which seasons are expanded; a row
    // here only describes one. Seasons already expanded came from watch activity, a finale,
    // or re-adoption from a Sonarr tag, and which is not known, so they start as `watched`
    // with no user or time; the show page shows such a row without a reason.
    // requested_seasons snapshots which seasons an automatic enrolment treats as requested,
    // taken before any Sonarr change: a retry after a partial baseline would otherwise read
    // monitoring that the baseline had already changed. NULL (a pending row from before this
    // migration) means none, today's behaviour.
    version: 29,
    up(db) {
      db.exec(`
        ALTER TABLE new_show_triage_pending_enrollments ADD COLUMN requested_seasons TEXT;
        CREATE TABLE rolling_expanded_seasons (
          rolling_show_id INTEGER NOT NULL,
          season_number INTEGER NOT NULL,
          reason TEXT NOT NULL CHECK(reason IN ('watched', 'finale', 'requested', 'manual')),
          user_id INTEGER,
          expanded_at TEXT,
          PRIMARY KEY (rolling_show_id, season_number),
          FOREIGN KEY (rolling_show_id) REFERENCES rolling_shows(id) ON DELETE CASCADE,
          FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE SET NULL
        );
        INSERT OR IGNORE INTO rolling_expanded_seasons (rolling_show_id, season_number, reason)
          SELECT rs.id, CAST(season.value AS INTEGER), 'watched'
          -- json_each throws on malformed JSON, which would block startup; parseJson reads
          -- such a value as no expanded seasons, so the migration does too.
          FROM rolling_shows rs,
            json_each(CASE WHEN json_valid(rs.expanded_seasons) THEN rs.expanded_seasons ELSE '[]' END) season
          WHERE CAST(season.value AS INTEGER) > 0;
      `);
    },
  },
  {
    version: 30,
    up(db) {
      createCredentialKey(db);
      const previousSecureDelete = db.pragma("secure_delete", { simple: true }) as number;
      // Reduce plaintext remnants in rewritten SQLite pages. Old WAL frames and
      // backups can still contain plaintext.
      db.pragma("secure_delete = ON");
      try {
        const read = db.prepare("SELECT value FROM settings WHERE key = ?");
        const update = db.prepare("UPDATE settings SET value = ? WHERE key = ?");
        for (const setting of Object.keys(credentialFields) as CredentialSetting[]) {
          const row = read.get(setting) as { value: string } | undefined;
          if (!row) continue;
          let value: Record<string, unknown>;
          try {
            value = JSON.parse(row.value);
          } catch {
            throw new CredentialStorageError("An integration setting is invalid. Restore a compatible database backup.");
          }
          if (!value || typeof value !== "object" || Array.isArray(value)) {
            throw new CredentialStorageError("An integration setting is invalid. Restore a compatible database backup.");
          }
          const field = credentialFields[setting];
          const plaintext = value[field];
          if (plaintext === undefined || plaintext === null || plaintext === "") continue;
          const owner = setting === "plexOwner" ? value.plexId : "global";
          if (typeof plaintext !== "string" || typeof owner !== "string" || !owner) {
            throw new CredentialStorageError("An integration credential record is invalid. Restore a compatible database backup.");
          }
          value[field] = encryptCredential(db, setting, owner, plaintext);
          update.run(JSON.stringify(value), setting);
        }
      } finally {
        db.pragma(`secure_delete = ${previousSecureDelete}`);
      }
    },
  },
];

export function runMigrations(db: Database.Database, logger?: Logger, targetVersion?: number): void {
  let currentVersion = db.pragma("user_version", { simple: true }) as number;
  const latestVersion = migrations[migrations.length - 1]?.version ?? 0;
  if (currentVersion > latestVersion) throw new Error("This database requires a newer Pacearr build.");
  const finalVersion = Math.min(targetVersion ?? latestVersion, latestVersion);
  if (currentVersion >= finalVersion) return;

  for (const migration of migrations) {
    if (migration.version <= currentVersion || migration.version > finalVersion) continue;
    logger?.info("Applying database migration", { from: currentVersion, to: migration.version });
    db.transaction(() => {
      migration.up(db);
      db.pragma(`user_version = ${migration.version}`);
    })();
    currentVersion = migration.version;
  }
}
