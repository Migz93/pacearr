import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import express, { type NextFunction, type Request, type Response } from "express";
import helmet from "helmet";
import type { AppSettings, JobInfo, LogEntry, PlexConfigPayload, PlexConnectionOption, SessionUser, UserRecord } from "../shared/types.js";
import { isHistoryCategory } from "../shared/history.js";
import { createSessionId, isValidSignature, signedValue } from "./auth.js";
import type { RuntimeConfig } from "./config.js";
import { DEFAULT_APP_SETTINGS, MAX_SAFE_RETENTION_DAYS, PacearrDatabase } from "./db/index.js";
import { buildIntegrationUrl, IntegrationUrlError } from "./integrations/request.js";
import { PlexIntegration } from "./integrations/plex.js";
import { SonarrIntegration } from "./integrations/sonarr.js";
import { CredentialStorageError } from "./security/credentials.js";
import { TautulliIntegration } from "./integrations/tautulli.js";
import { ImageCacheService } from "./image-cache.js";
import { JobScheduler } from "./job-scheduler.js";
import { Logger } from "./logger.js";
import { createGlobalRateLimiter, createSignInRateLimiter } from "./rate-limit.js";
import { normaliseScheduleIntervalDays, normaliseScheduleIntervalHours, normaliseScheduleIntervalMinutes, parseScheduleIntervalMinutes, scheduleIntervalValueInUnit } from "./schedule-interval.js";
import { PendingWork } from "./shutdown.js";
import { PacearrServices } from "./services.js";
import { APP_VERSION, BUILD_CHANNEL, BUILD_COMMIT } from "./version.js";

declare module "express-serve-static-core" {
  interface Request {
    sessionUser?: SessionUser | null;
  }
}

function parseCookies(rawCookie = "") {
  return rawCookie.split(";").map((part) => part.trim()).filter(Boolean).reduce<Map<string, string>>((acc, pair) => {
    const index = pair.indexOf("=");
    if (index !== -1) acc.set(pair.slice(0, index), decodeURIComponent(pair.slice(index + 1)));
    return acc;
  }, new Map());
}

/**
 * Reads today's active log file directly rather than merging every retained rotated
 * file: the log viewer only needs a bounded, restart-surviving source for whatever the
 * in-memory ring hasn't kept, not the app's full retention history. Returns an empty
 * array (not the ring's job to fill in for this function) if the file is missing,
 * unreadable, or just freshly rotated — normal right after the very first log write of
 * a fresh install, or just after midnight's daily rotation.
 */
function readTodaysLogEntries(logger: Logger): LogEntry[] {
  let raw: string;
  try {
    const filePath = logger.currentLogFilePath;
    const descriptor = fs.openSync(filePath, "r");
    try {
      const size = fs.fstatSync(descriptor).size;
      const tailSize = Math.min(size, 1_000_000);
      const offset = size - tailSize;
      const buffer = Buffer.alloc(tailSize);
      const bytesRead = fs.readSync(descriptor, buffer, 0, tailSize, offset);
      raw = buffer.subarray(0, bytesRead).toString("utf8");
      // If the tail begins in the middle of a line, discard that partial entry. A
      // tail beginning immediately after a newline already starts at a full entry.
      if (tailSize < size && offset > 0) {
        const precedingByte = Buffer.alloc(1);
        fs.readSync(descriptor, precedingByte, 0, 1, offset - 1);
        if (precedingByte[0] !== 0x0a) raw = raw.slice(raw.indexOf("\n") + 1);
      }
    } finally {
      fs.closeSync(descriptor);
    }
  } catch {
    return [];
  }
  const entries: LogEntry[] = [];
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line) as Partial<LogEntry>;
      if (typeof parsed.timestamp === "string" && typeof parsed.message === "string" &&
        (parsed.level === "debug" || parsed.level === "info" || parsed.level === "warn" || parsed.level === "error")) {
        entries.push({ timestamp: parsed.timestamp, level: parsed.level, message: parsed.message, ...(parsed.meta !== undefined ? { meta: parsed.meta } : {}) });
      }
    } catch {
      // A partially written final line must not make the log viewer unavailable.
    }
  }
  return entries;
}

/**
 * Combines today's file with the in-memory ring rather than treating one as a fallback
 * for the other: right after a restart the ring is empty and the file carries recent
 * history, but right after midnight's rotation it's the reverse — the fresh file is
 * still near-empty while the ring still holds the tail end of yesterday's entries (that
 * file is already rotated away and not re-read, by design). Bounded to two small
 * sources — one day's plain-text file plus up to 500 ring entries, no gzip, no scanning
 * prior days — so merging stays cheap.
 */
export function readRecentLogEntries(logger: Logger): LogEntry[] {
  return mergeLogEntries(readTodaysLogEntries(logger), logger.getRecentLogs(500));
}

/**
 * Deduplicates and chronologically sorts entries from multiple sources (today's log file,
 * the in-memory ring). timestamp+message alone isn't a safe dedup key: a synchronous loop
 * can log the same message text for several different items within the same millisecond
 * (e.g. reconcileRollingShows's per-show skip log), varying only in meta — collapsing
 * those would silently drop all but one. Includes level and meta in the key for that
 * reason, matching what this replaced before the ring/file merge existed.
 */
export function mergeLogEntries(...sources: LogEntry[][]): LogEntry[] {
  const merged = new Map<string, LogEntry>();
  for (const source of sources) {
    for (const entry of source) {
      merged.set(`${entry.timestamp} ${entry.level} ${entry.message} ${JSON.stringify(entry.meta)}`, entry);
    }
  }
  return [...merged.values()].sort((a, b) => a.timestamp.localeCompare(b.timestamp));
}

function requiredString(value: unknown, name: string) {
  if (typeof value !== "string" || value.trim() === "") throw new Error(`${name} is required.`);
  return value.trim();
}

function seriesIdList(value: unknown): number[] | null {
  if (!Array.isArray(value) || !value.every((item) => Number.isSafeInteger(item) && item > 0)) return null;
  return value as number[];
}

function parseServerUrl(url: string) {
  try {
    const parsed = new URL(url);
    return {
      hostname: parsed.hostname,
      port: Number(parsed.port || (parsed.protocol === "https:" ? 443 : 80)),
      useSsl: parsed.protocol === "https:",
    };
  } catch {
    return {};
  }
}

function readPreviousConnection<T>(read: () => T): T | null {
  try {
    return read();
  } catch (error) {
    if (!(error instanceof CredentialStorageError)) throw error;
    // A replacement must not depend on decrypting the value it replaces.
    return null;
  }
}

function buildManualPlexUrl(host: unknown, port: unknown, useSsl: unknown): string {
  const hostname = typeof host === "string" ? host.trim() : "";
  if (!hostname || /[\s/\\?#@%]/.test(hostname) ||
      typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new IntegrationUrlError("Enter a hostname or IP address and a whole-number port from 1 to 65535.");
  }
  const authority = hostname.includes(":") && !hostname.startsWith("[") ? `[${hostname}]` : hostname;
  return buildIntegrationUrl(`${useSsl ? "https" : "http"}://${authority}:${port}`, "").origin;
}

function buildPlexSettingsFromPayload(token: string, payload: PlexConfigPayload | { serverUrl?: string; machineIdentifier?: string }) {
  if ("mode" in payload && payload.mode === "manual") {
    const serverUrl = buildManualPlexUrl(payload.hostname, payload.port, payload.useSsl);
    return {
      serverUrl,
      machineIdentifier: "",
      token,
    };
  }

  return {
    serverUrl: requiredString(payload.serverUrl, "serverUrl"),
    machineIdentifier: typeof payload.machineIdentifier === "string" ? payload.machineIdentifier.trim() : "",
    token,
  };
}

const JOB_LABELS: Record<string, { name: string; intervalDescription: (settings: AppSettings) => string; nextRunLabel?: string }> = {
  "session-check": {
    name: "Plex session fallback check",
    intervalDescription: (settings) => `Fallback every ${settings.sessionPollIntervalMinutes} minute${settings.sessionPollIntervalMinutes !== 1 ? "s" : ""}`,
  },
  "tautulli-session-check": {
    name: "Tautulli active session check",
    intervalDescription: (settings) => `Every ${settings.tautulliSessionPollIntervalMinutes} minute${settings.tautulliSessionPollIntervalMinutes !== 1 ? "s" : ""} when Tautulli is enabled`,
  },
  "history-import": {
    name: "History import",
    intervalDescription: (settings) => `Every ${settings.historyImportIntervalHours} hour${settings.historyImportIntervalHours !== 1 ? "s" : ""}`,
  },
  "full-history-reconcile": {
    name: "Full history reconciliation",
    intervalDescription: (settings) => `Every ${settings.fullHistoryReconcileIntervalDays} day${settings.fullHistoryReconcileIntervalDays !== 1 ? "s" : ""}`,
  },
  "rolling-reconcile": {
    name: "Rolling reconciliation",
    intervalDescription: (settings) => `Every ${settings.rollingReconcileIntervalHours} hour${settings.rollingReconcileIntervalHours !== 1 ? "s" : ""}`,
  },
  "sonarr-library-refresh": {
    name: "Sonarr library refresh",
    intervalDescription: (settings) => `Every ${settings.sonarrLibraryRefreshIntervalHours} hour${settings.sonarrLibraryRefreshIntervalHours !== 1 ? "s" : ""}`,
  },
  "recommendation-refresh": {
    name: "Recommendation calculation",
    intervalDescription: (settings) => `Every ${settings.recommendationRefreshIntervalHours} hour${settings.recommendationRefreshIntervalHours !== 1 ? "s" : ""}`,
  },
  "new-show-triage": {
    name: "New Sonarr show triage",
    intervalDescription: (settings) => `Every ${settings.newShowTriageIntervalMinutes} minute${settings.newShowTriageIntervalMinutes !== 1 ? "s" : ""} when enabled`,
  },
};

export function createApp(config: RuntimeConfig, scheduler?: JobScheduler) {
  const logger = new Logger(config.dataDir);
  const db = new PacearrDatabase(config, logger);
  const work = new PendingWork();
  const imageCache = new ImageCacheService(config.dataDir, logger);
  const services = new PacearrServices(db, logger, imageCache, config.dataDir, work);
  const app = express();
  let stopping = false;
  const rejectDuringShutdown = (_req: Request, res: Response, next: NextFunction) => {
    if (stopping) {
      res.setHeader("Connection", "close");
      res.status(503).json({ error: "Server is shutting down." });
      return;
    }
    next();
  };
  app.use(rejectDuringShutdown);
  const sessionSecret = db.getSessionSecret();

  function isAnyJobRunning(...ids: string[]) {
    return scheduler?.listJobs().some((job) => ids.includes(job.id) && job.running) ?? false;
  }

  function recommendationRefreshTargetId() {
    return db.getSonarrLibraryCache() ? "recommendation-refresh" : "sonarr-library-refresh";
  }

  function runRecommendationRefreshNow() {
    return scheduler?.runNowOrQueue(recommendationRefreshTargetId()) ?? false;
  }

  if (db.getAppSettings().trustProxy) app.set("trust proxy", 1);

  app.use(helmet({
    contentSecurityPolicy: {
      directives: {
        ...helmet.contentSecurityPolicy.getDefaultDirectives(),
        // The About page reads the public release feed directly from GitHub.
        "connect-src": ["'self'", "https://plex.tv", "https://api.github.com"],
        "img-src": ["'self'", "data:"],
        "upgrade-insecure-requests": null,
      },
    },
    crossOriginOpenerPolicy: { policy: "same-origin-allow-popups" },
    hsts: false,
  }));
  // Applies to every route. Built assets, cached images and the favicon are
  // exempt from the count (see rate-limit.ts); /images still requires a session.
  app.use(createGlobalRateLimiter(logger));
  app.use(express.json({ limit: "2mb" }));
  app.use(rejectDuringShutdown);

  app.use((req, _res, next) => {
    const raw = parseCookies(req.headers.cookie).get(config.sessionCookieName);
    if (!raw) {
      req.sessionUser = null;
      next();
      return;
    }
    const [sessionId, signature] = raw.split(".");
    if (!sessionId || !signature || !isValidSignature(sessionSecret, sessionId, signature)) {
      req.sessionUser = null;
      next();
      return;
    }
    req.sessionUser = db.getSession(sessionId);
    next();
  });

  function requireAuth(req: Request, res: Response, next: NextFunction) {
    if (!req.sessionUser) {
      res.status(401).json({ error: "Authentication required." });
      return;
    }
    next();
  }

  function setSessionCookie(req: Request, res: Response, sessionId: string) {
    const signed = `${sessionId}.${signedValue(sessionSecret, sessionId)}`;
    res.setHeader("Set-Cookie", `${config.sessionCookieName}=${encodeURIComponent(signed)}; HttpOnly; Path=/; SameSite=Strict${req.secure ? "; Secure" : ""}; Max-Age=${Math.floor(config.sessionTtlMs / 1000)}`);
  }

  app.get("/api/bootstrap/status", (req, res) => {
    res.json(db.getBootstrapStatus(Boolean(req.sessionUser)));
  });

  app.get("/api/auth/session", (req, res) => {
    res.json({ authenticated: Boolean(req.sessionUser), user: req.sessionUser ?? null });
  });

  app.post("/api/auth/plex", createSignInRateLimiter(logger), work.handler(async (req, res) => {
    const token = requiredString((req.body as { authToken?: string }).authToken, "authToken");
    const account = await PlexIntegration.fetchAccountByToken(token);
    const existingOwner = db.getPlexOwnerIdentity();
    if (existingOwner && existingOwner.plexId !== account.plexId) {
      res.status(403).json({ error: "Only the configured Plex owner can sign in." });
      return;
    }
    // Match the sidebar's image policy: session data must point at a local
    // cached image rather than exposing the browser to an external Plex URL.
    const cachedAvatarUrl = await imageCache.ensureAvatarCached(account.plexId, account.avatarUrl);
    db.savePlexOwner({ ...account, avatarUrl: cachedAvatarUrl });
    const sessionId = createSessionId();
    db.createSession(sessionId, account.plexId, new Date(Date.now() + config.sessionTtlMs).toISOString());
    setSessionCookie(req, res, sessionId);
    logger.info("Plex owner signed in", { plexId: account.plexId, username: account.username });
    res.json({ ok: true, user: { plexId: account.plexId, username: account.username, displayName: account.displayName, email: account.email, avatarUrl: cachedAvatarUrl } });
  }));

  app.post("/api/auth/logout", requireAuth, (req, res) => {
    const raw = parseCookies(req.headers.cookie).get(config.sessionCookieName);
    const sessionId = raw?.split(".")[0];
    if (sessionId) db.deleteSession(sessionId);
    res.setHeader("Set-Cookie", `${config.sessionCookieName}=; HttpOnly; Path=/; SameSite=Lax${req.secure ? "; Secure" : ""}; Max-Age=0`);
    res.json({ ok: true });
    logger.info("User signed out", { plexId: req.sessionUser?.plexId ?? null });
  });

  app.post("/api/plex/discover", requireAuth, work.handler(async (req, res) => {
    const token = requiredString((req.body as { token?: string }).token ?? db.getPlexOwnerToken(), "token");
    const servers = await PlexIntegration.discoverServers(token);
    logger.info("Plex server discovery completed", { servers: servers.length });
    res.json({ servers });
  }));

  app.get("/api/setup/plex/servers", requireAuth, work.handler(async (_req, res) => {
    const token = requiredString(db.getPlexOwnerToken(), "Plex owner token");
    const servers = await PlexIntegration.discoverServers(token);
    const options: PlexConnectionOption[] = [];
    for (const server of servers) {
      for (const connection of server.connections) {
        try {
          const parsed = new URL(connection.uri);
          options.push({
            name: server.name,
            uri: connection.uri,
            machineIdentifier: server.machineIdentifier,
            address: parsed.hostname,
            port: Number(parsed.port || (parsed.protocol === "https:" ? 443 : 80)),
            protocol: parsed.protocol === "https:" ? "https" : "http",
            local: connection.local,
          });
        } catch {
          logger.warn("Skipping invalid Plex server URI from discovery", { uri: connection.uri });
        }
      }
    }
    res.json(options);
  }));

  app.post("/api/settings/plex/test", requireAuth, work.handler(async (req, res) => {
    const token = requiredString(db.getPlexOwnerToken(), "Plex owner token");
    const settings = buildPlexSettingsFromPayload(token, req.body as PlexConfigPayload);
    const result = await new PlexIntegration(settings, logger, work).testConnection();
    res.status(result.ok ? 200 : 400).json({ ok: result.ok, message: result.message });
  }));

  app.post("/api/settings/plex", requireAuth, work.handler(async (req, res) => {
    const token = requiredString(db.getPlexOwnerToken(), "Plex owner token");
    const previousSettings = readPreviousConnection(() => db.getPlexSettings());
    const settings = buildPlexSettingsFromPayload(token, req.body as PlexConfigPayload);
    const result = await new PlexIntegration(settings, logger, work).testConnection();
    if (!result.ok) {
      res.status(400).json({ ok: result.ok, message: result.message });
      return;
    }
    if (!settings.machineIdentifier) {
      settings.machineIdentifier = result.machineIdentifier ?? "";
    }
    db.savePlexSettings(settings);
    services.invalidateSourceIdentityScope("plex");
    const connectionChanged = previousSettings?.serverUrl !== settings.serverUrl
      || previousSettings?.token !== settings.token
      || previousSettings?.machineIdentifier !== settings.machineIdentifier;
    if (connectionChanged) services.restartPlexSessionMonitor();
    logger.info("Plex settings saved", { serverUrl: settings.serverUrl, machineIdentifier: settings.machineIdentifier || null });
    try {
      await services.discoverPlexUsers();
    } finally {
      // Setup can be complete from this save. Resuming only once discovery settles
      // lets a history-import catch-up attribute events to known users directly;
      // discovery only re-links orphans whose account ID is unambiguous. A failed
      // discovery still cannot leave waiting jobs without a timer.
      scheduler?.resumeAfterSetup();
    }
    // A new server's history would otherwise wait for the next scheduled import.
    // Queued only after discovery succeeds, for the same reason. Before setup
    // completes, the run waits for it.
    if (connectionChanged) scheduler?.runNowOrQueue("history-import");
    res.json({ ok: true, plex: db.getPlexSettingsView(), users: await services.listUsers() });
  }));

  app.post("/api/settings/plex/repair", requireAuth, work.handler(async (req, res) => {
    const connection = db.getPlexSettingsView();
    if (!connection?.serverUrl) {
      res.status(400).json({ error: "Save a Plex server connection in Settings first." });
      return;
    }
    const expected = req.body as Pick<typeof connection, "serverUrl" | "machineIdentifier"> | undefined;
    if (expected?.serverUrl !== connection.serverUrl || expected.machineIdentifier !== (connection.machineIdentifier ?? "")) {
      res.status(409).json({ error: "The saved Plex server has changed. Reload Settings and try again." });
      return;
    }

    let token: string | undefined;
    try {
      token = db.getPlexOwnerToken();
    } catch (error) {
      if (!(error instanceof CredentialStorageError)) throw error;
    }
    if (!token) {
      res.status(400).json({ error: "Sign in to Plex again, then retry the connection repair." });
      return;
    }

    const result = await new PlexIntegration({ ...connection, token }, logger, work).testConnection({ requireLibraryAccess: true });
    if (!result.ok) {
      res.status(400).json({ error: result.message });
      return;
    }
    if (!result.machineIdentifier || (connection.machineIdentifier && result.machineIdentifier !== connection.machineIdentifier)) {
      res.status(400).json({ error: "The Plex server identity could not be verified. Check the saved server address." });
      return;
    }
    if (!db.repairPlexConnectionToken(connection, result.machineIdentifier, token)) {
      res.status(409).json({ error: "The Plex account or server changed during validation. Reload Settings and try again." });
      return;
    }

    services.invalidateSourceIdentityScope("plex");
    services.restartPlexSessionMonitor();
    res.json({ plex: db.getPlexSettingsView() });
  }));

  app.post("/api/settings/sonarr/test", requireAuth, work.handler(async (req, res) => {
    const settings = {
      baseUrl: requiredString(req.body.baseUrl, "baseUrl"),
      apiKey: requiredString((typeof req.body.apiKey === "string" && req.body.apiKey.trim()) || db.getSonarrSettings()?.apiKey, "apiKey"),
    };
    const { ok, message } = await new SonarrIntegration(settings, logger).testConnection();
    res.json({ ok, message });
  }));

  app.post("/api/settings/sonarr", requireAuth, work.handler(async (req, res) => {
    const settings = {
      baseUrl: requiredString(req.body.baseUrl, "baseUrl"),
      apiKey: requiredString((typeof req.body.apiKey === "string" && req.body.apiKey.trim()) || db.getSonarrSettings()?.apiKey, "apiKey"),
    };
    const result = await new SonarrIntegration(settings, logger).testConnection();
    if (!result.ok) {
      res.status(400).json({ ok: result.ok, message: result.message });
      return;
    }
    db.saveSonarrSettings(settings);
    logger.info("Sonarr settings saved", { baseUrl: settings.baseUrl });
    scheduler?.resumeAfterSetup();
    // An active refresh may still be using the old connection; retain one follow-up so
    // the saved credentials always produce a current library snapshot.
    scheduler?.runNowOrQueue("sonarr-library-refresh");
    res.json({ ok: true, sonarr: db.getSonarrSettingsView() });
  }));

  // Import from Sonarr tags is two steps: a read-only preview the administrator confirms,
  // then the import, which is limited to the series IDs that preview listed.
  app.get("/api/sonarr/tag-import", requireAuth, work.handler(async (_req, res) => {
    res.json(await services.previewSonarrTagImport());
  }));
  app.post("/api/sonarr/tag-import", requireAuth, work.handler(async (req, res) => {
    const enrollSeriesIds = seriesIdList(req.body.enrollSeriesIds);
    const ignoreSeriesIds = seriesIdList(req.body.ignoreSeriesIds);
    const confirmationToken = req.body.confirmationToken;
    if (typeof confirmationToken !== "string" || !enrollSeriesIds || !ignoreSeriesIds) {
      res.status(400).json({ error: "A confirmation token and arrays of series IDs are required." });
      return;
    }
    const result = await services.importFromSonarrTags({ confirmationToken, enrollSeriesIds, ignoreSeriesIds });
    if (!result.ok) {
      res.status(409).json({ error: result.message });
      return;
    }
    if (result.enrolled > 0 || result.ignored > 0) runRecommendationRefreshNow();
    if (result.enrolled > 0 && scheduler) {
      // Re-adopted shows are reconciled against the latest playback history rather than
      // waiting for the next scheduled runs: read Plex and Tautulli in full first, then
      // reconcile, so the reconcile sees every viewer's current position.
      logger.info("Sonarr tag import re-adopted shows; scheduling full history reconciliation then rolling reconciliation", { enrolled: result.enrolled });
      // runAfterActiveAndWait waits out a full read already in progress and then runs a
      // fresh one, so the rolling reconcile never starts ahead of the history it needs.
      void work.track(scheduler.runAfterActiveAndWait("full-history-reconcile")
        .then((completed) => {
          if (!completed) {
            logger.warn("Full history reconciliation after the Sonarr tag import did not complete; re-adopted shows stay protected from cleanup until one succeeds", { enrolled: result.enrolled });
          }
          // Still run: it reconciles every other show, and skips the protected ones.
          scheduler.runNowOrQueue("rolling-reconcile");
        })
        .catch((error) => logger.warn("Post-import reconciliation failed to start", { error: error instanceof Error ? error.message : String(error) })));
    }
    res.json(result);
  }));

  app.post("/api/settings/tautulli/test", requireAuth, work.handler(async (req, res) => {
    const settings = {
      enabled: true,
      baseUrl: requiredString(req.body.baseUrl, "baseUrl"),
      apiKey: requiredString((typeof req.body.apiKey === "string" && req.body.apiKey.trim()) || db.getTautulliApiKey(), "apiKey"),
    };
    const { ok, message } = await new TautulliIntegration(settings, logger).testConnection();
    res.json({ ok, message });
  }));

  app.post("/api/settings/tautulli", requireAuth, (req, res) => {
    const body = req.body as { enabled?: boolean; baseUrl?: string; apiKey?: string };
    const enabled = Boolean(body.enabled);
    const baseUrl = typeof body.baseUrl === "string" ? body.baseUrl.trim() : "";
    if (baseUrl) buildIntegrationUrl(baseUrl, "");
    const replacement = typeof body.apiKey === "string" ? body.apiKey.trim() : "";
    const existing = enabled && baseUrl ? readPreviousConnection(() => db.getTautulliSettings()) : null;
    const apiKey = enabled && baseUrl ? replacement || existing?.apiKey || db.getTautulliApiKey() : "";
    db.saveTautulliSettings({ enabled, baseUrl, ...(replacement ? { apiKey: replacement } : {}) });
    const usable = Boolean(enabled && baseUrl && apiKey);
    scheduler?.updateJob("tautulli-session-check", { enabled: usable });
    services.invalidateSourceIdentityScope("tautulli");
    logger.info("Tautulli settings saved", { enabled, configured: usable });
    // Import a newly usable or changed Tautulli's history now rather than at the
    // next scheduled import.
    if (usable && (!existing?.enabled || existing.baseUrl !== baseUrl || existing.apiKey !== apiKey)) {
      scheduler?.runNowOrQueue("history-import");
    }
    res.json({ ok: true, tautulli: db.getTautulliSettingsView() });
  });

  app.patch("/api/settings/app", requireAuth, (req, res) => {
    const body = req.body as Partial<AppSettings>;
    const patch: Partial<AppSettings> = {};
    if (body.dryRun !== undefined) patch.dryRun = Boolean(body.dryRun);
    if (body.artworkEnabled !== undefined) patch.artworkEnabled = Boolean(body.artworkEnabled);
    if (body.sonarrTagsEnabled !== undefined) patch.sonarrTagsEnabled = Boolean(body.sonarrTagsEnabled);
    if (body.viewerActivityWindowDays !== undefined) patch.viewerActivityWindowDays = Math.max(1, Math.floor(Number(body.viewerActivityWindowDays) || 30));
    if (body.historyRetentionDays !== undefined) {
      const retentionDays = Number(body.historyRetentionDays);
      patch.historyRetentionDays = Math.min(MAX_SAFE_RETENTION_DAYS, Math.max(1, Math.floor(Number.isFinite(retentionDays) ? retentionDays : DEFAULT_APP_SETTINGS.historyRetentionDays)));
    }
    if (body.sessionPollIntervalMinutes !== undefined) {
      patch.sessionPollIntervalMinutes = normaliseScheduleIntervalMinutes(body.sessionPollIntervalMinutes, DEFAULT_APP_SETTINGS.sessionPollIntervalMinutes);
    }
    if (body.tautulliSessionPollIntervalMinutes !== undefined) {
      patch.tautulliSessionPollIntervalMinutes = normaliseScheduleIntervalMinutes(body.tautulliSessionPollIntervalMinutes, DEFAULT_APP_SETTINGS.tautulliSessionPollIntervalMinutes);
    }
    if (body.historyImportIntervalHours !== undefined) {
      patch.historyImportIntervalHours = normaliseScheduleIntervalHours(body.historyImportIntervalHours, DEFAULT_APP_SETTINGS.historyImportIntervalHours);
    }
    if (body.fullHistoryReconcileIntervalDays !== undefined) {
      patch.fullHistoryReconcileIntervalDays = normaliseScheduleIntervalDays(
        body.fullHistoryReconcileIntervalDays,
        DEFAULT_APP_SETTINGS.fullHistoryReconcileIntervalDays
      );
    }
    if (body.rollingReconcileIntervalHours !== undefined) {
      patch.rollingReconcileIntervalHours = normaliseScheduleIntervalHours(body.rollingReconcileIntervalHours, DEFAULT_APP_SETTINGS.rollingReconcileIntervalHours);
    }
    if (body.sonarrLibraryRefreshIntervalHours !== undefined) {
      patch.sonarrLibraryRefreshIntervalHours = normaliseScheduleIntervalHours(body.sonarrLibraryRefreshIntervalHours, DEFAULT_APP_SETTINGS.sonarrLibraryRefreshIntervalHours);
    }
    if (body.recommendationRefreshIntervalHours !== undefined) {
      patch.recommendationRefreshIntervalHours = normaliseScheduleIntervalHours(body.recommendationRefreshIntervalHours, DEFAULT_APP_SETTINGS.recommendationRefreshIntervalHours);
    }
    if (body.progressiveCleanupEnabled !== undefined) patch.progressiveCleanupEnabled = Boolean(body.progressiveCleanupEnabled);
    if (body.progressiveCleanupDelayDays !== undefined) {
      const delayDays = Number(body.progressiveCleanupDelayDays);
      patch.progressiveCleanupDelayDays = Math.max(0, Math.floor(Number.isFinite(delayDays) ? delayDays : DEFAULT_APP_SETTINGS.progressiveCleanupDelayDays));
    }
    if (body.recommendationMinimumSavingsGb !== undefined) {
      patch.recommendationMinimumSavingsGb = Math.max(0, Number(body.recommendationMinimumSavingsGb) || 0);
    }
    if (body.trustProxy !== undefined) patch.trustProxy = Boolean(body.trustProxy);
    if (body.onboardingComplete !== undefined) patch.onboardingComplete = Boolean(body.onboardingComplete);
    if (body.earlyPrefetchEnabled !== undefined) {
      if (typeof body.earlyPrefetchEnabled !== "boolean") {
        res.status(400).json({ error: "earlyPrefetchEnabled must be a boolean." });
        return;
      }
      patch.earlyPrefetchEnabled = body.earlyPrefetchEnabled;
    }
    if (body.earlyPrefetchTriggerEpisodesRemaining !== undefined) {
      const trigger = Number(body.earlyPrefetchTriggerEpisodesRemaining);
      patch.earlyPrefetchTriggerEpisodesRemaining = Math.max(1, Math.floor(Number.isFinite(trigger) ? trigger : DEFAULT_APP_SETTINGS.earlyPrefetchTriggerEpisodesRemaining));
    }
    if (body.earlyPrefetchEpisodeCount !== undefined) {
      const count = Number(body.earlyPrefetchEpisodeCount);
      patch.earlyPrefetchEpisodeCount = Math.max(1, Math.floor(Number.isFinite(count) ? count : DEFAULT_APP_SETTINGS.earlyPrefetchEpisodeCount));
    }
    if (body.expandNextSeasonOnFinaleEnabled !== undefined) {
      if (typeof body.expandNextSeasonOnFinaleEnabled !== "boolean") {
        res.status(400).json({ error: "expandNextSeasonOnFinaleEnabled must be a boolean." });
        return;
      }
      patch.expandNextSeasonOnFinaleEnabled = body.expandNextSeasonOnFinaleEnabled;
    }
    const previousSettings = db.getAppSettings();
    if (body.newShowTriageEnabled !== undefined) {
      if (typeof body.newShowTriageEnabled !== "boolean") {
        res.status(400).json({ error: "newShowTriageEnabled must be a boolean." });
        return;
      }
      patch.newShowTriageEnabled = body.newShowTriageEnabled;
      // The General settings form submits its current toggle value with every save.
      // Move the boundary only on a real off → on transition, otherwise an unrelated
      // settings change would make already-arrived series look new again.
      patch.newShowTriageEnabledAt = body.newShowTriageEnabled
        ? previousSettings.newShowTriageEnabled ? previousSettings.newShowTriageEnabledAt : new Date().toISOString()
        : null;
    }
    if (body.searchNewlyMonitoredSeasonsEnabled !== undefined) {
      if (typeof body.searchNewlyMonitoredSeasonsEnabled !== "boolean") {
        res.status(400).json({ error: "searchNewlyMonitoredSeasonsEnabled must be a boolean." });
        return;
      }
      patch.searchNewlyMonitoredSeasonsEnabled = body.searchNewlyMonitoredSeasonsEnabled;
    }
    if (body.newShowTriageEpisodeThreshold !== undefined) {
      const threshold = Number(body.newShowTriageEpisodeThreshold);
      patch.newShowTriageEpisodeThreshold = Math.max(1, Math.floor(Number.isFinite(threshold) ? threshold : DEFAULT_APP_SETTINGS.newShowTriageEpisodeThreshold));
    }
    if (body.newShowTriageIntervalMinutes !== undefined) {
      patch.newShowTriageIntervalMinutes = normaliseScheduleIntervalMinutes(body.newShowTriageIntervalMinutes, DEFAULT_APP_SETTINGS.newShowTriageIntervalMinutes);
    }
    // The season check runs in the triage poll, so it is active only while both are on.
    // Each time it becomes active it gets a new activation number, which stops a poll
    // started under an earlier one. A counter, unlike a timestamp, can never repeat.
    const seasonSearchActive = (settings: AppSettings) => settings.newShowTriageEnabled && settings.searchNewlyMonitoredSeasonsEnabled;
    const seasonSearchBecameActive = !seasonSearchActive(previousSettings) && seasonSearchActive({ ...previousSettings, ...patch });
    if (seasonSearchBecameActive) patch.searchNewlyMonitoredSeasonsActivation = previousSettings.searchNewlyMonitoredSeasonsActivation + 1;
    const appSettings = db.updateAppSettings(patch);
    logger.info("Application settings updated", { changed: Object.keys(patch), dryRun: appSettings.dryRun });
    scheduler?.updateJob("session-check", { intervalMs: appSettings.sessionPollIntervalMinutes * 60 * 1000 });
    scheduler?.updateJob("tautulli-session-check", { intervalMs: appSettings.tautulliSessionPollIntervalMinutes * 60 * 1000 });
    scheduler?.updateJob("history-import", { intervalMs: appSettings.historyImportIntervalHours * 60 * 60 * 1000 });
    scheduler?.updateJob("full-history-reconcile", { intervalMs: appSettings.fullHistoryReconcileIntervalDays * 24 * 60 * 60 * 1000 });
    scheduler?.updateJob("rolling-reconcile", { intervalMs: appSettings.rollingReconcileIntervalHours * 60 * 60 * 1000 });
    scheduler?.updateJob("sonarr-library-refresh", { intervalMs: appSettings.sonarrLibraryRefreshIntervalHours * 60 * 60 * 1000 });
    scheduler?.updateJob("recommendation-refresh", { intervalMs: appSettings.recommendationRefreshIntervalHours * 60 * 60 * 1000 });
    scheduler?.updateJob("new-show-triage", { intervalMs: appSettings.newShowTriageIntervalMinutes * 60 * 1000, enabled: appSettings.newShowTriageEnabled });
    if (!previousSettings.newShowTriageEnabled && appSettings.newShowTriageEnabled) {
      db.setNewShowTriageFallbackBaselineAt(null);
      logger.info("New Sonarr show triage enabled; existing Sonarr series will be ignored", { enabledAt: appSettings.newShowTriageEnabledAt });
      // Do not drop a new activation if the preceding activation is still
      // unwinding. The queued run uses the new activation boundary.
      scheduler?.runNowOrQueue("new-show-triage");
    }
    // Records kept from before the check was active would make every season monitored
    // meanwhile look newly requested; clearing them makes the next poll record without
    // searching. Nothing awaits between the activation update above and this clear.
    if (seasonSearchBecameActive) {
      db.clearNewShowTriageSearchedSeasons();
      logger.info("Searching newly monitored seasons enabled; currently monitored seasons will be recorded without searching");
    }
    if (previousSettings.dryRun && !appSettings.dryRun) {
      logger.info("Dry run disabled; scheduling immediate rolling monitoring reconciliation");
      scheduler?.runNow("rolling-reconcile");
    }
    // The library refresh reconciles Sonarr tags, which were left out of date while
    // tag writing was off or dry run was on.
    const tagsWereWritable = previousSettings.sonarrTagsEnabled && !previousSettings.dryRun;
    if (!tagsWereWritable && appSettings.sonarrTagsEnabled && !appSettings.dryRun) {
      logger.info("Sonarr tag writing is now active; scheduling a library refresh to catch tags up");
      scheduler?.runNowOrQueue("sonarr-library-refresh");
    }
    res.json({ app: appSettings });
  });

  app.get("/api/settings", requireAuth, (req, res) => {
    const plex = db.getPlexSettingsView();
    const parsedPlex = plex ? parseServerUrl(plex.serverUrl) : {};
    res.json({
      app: db.getAppSettings(),
      plex: plex ? { ...plex, ...parsedPlex } : null,
      sonarr: db.getSonarrSettingsView(),
      tautulli: db.getTautulliSettingsView(),
      jobs: scheduler?.listJobs() ?? [],
    });
  });

  app.get("/api/settings/logs", requireAuth, (req, res) => {
    const rawPage = Number(req.query.page ?? 1);
    const rawPageSize = Number(req.query.pageSize ?? 25);
    const page = Math.max(1, Number.isFinite(rawPage) ? rawPage : 1);
    const pageSize = Math.min(100, Math.max(1, Number.isFinite(rawPageSize) ? rawPageSize : 25));
    const levels = ["debug", "info", "warn", "error"] as const;
    const filter = levels.includes(req.query.filter as typeof levels[number]) ? req.query.filter as typeof levels[number] : "debug";
    const allowed = new Set(levels.slice(levels.indexOf(filter)));
    const search = typeof req.query.search === "string" ? req.query.search.toLowerCase().slice(0, 200) : "";
    const entries = readRecentLogEntries(logger);
    const filtered = entries
      .filter((entry) => allowed.has(entry.level))
      .filter((entry) => !search || entry.message.toLowerCase().includes(search) || JSON.stringify(entry.meta ?? "").toLowerCase().includes(search))
      .reverse();
    const start = (page - 1) * pageSize;
    res.json({
      results: filtered.slice(start, start + pageSize),
      pageInfo: {
        page,
        pageSize,
        pages: Math.max(1, Math.ceil(filtered.length / pageSize)),
        total: filtered.length,
      },
    });
  });

  app.get("/api/settings/jobs", requireAuth, (_req, res) => {
    const settings = db.getAppSettings();
    const jobs: JobInfo[] = (scheduler?.listJobs() ?? []).map((job) => {
      const label = JOB_LABELS[job.id];
      const sessionMonitorStatus = job.id === "session-check" ? services.getPlexSessionMonitorStatus() : null;
      return {
        ...job,
        name: label?.name ?? job.id,
        intervalDescription: label?.intervalDescription(settings) ?? "Manual",
        nextRunLabel: label?.nextRunLabel,
        isRunning: job.running,
        ...(sessionMonitorStatus ? {
          statusMode: sessionMonitorStatus.mode,
          statusDescription: sessionMonitorStatus.description,
        } : {}),
      };
    });
    res.json(jobs);
  });

  app.post("/api/settings/jobs/:id/run", requireAuth, (req, res) => {
    const jobId = String(req.params.id);
    // A manual recommendation calculation needs a library snapshot. Starting the
    // prerequisite job also triggers the calculation when it completes, so the UI never
    // reports a successful no-op on a cold cache.
    const targetId = jobId === "recommendation-refresh" ? recommendationRefreshTargetId() : jobId;
    // A manual library/recommendation action must not be lost to an in-flight scheduled
    // library fetch, which deliberately does not trigger the independent recurring calc.
    const triggered = targetId === "sonarr-library-refresh" || targetId === "recommendation-refresh"
      ? scheduler?.runNowOrQueue(targetId) ?? false
      : scheduler?.runNow(targetId) ?? false;
    res.json({ triggered, triggeredJobId: targetId });
  });

  app.patch("/api/settings/jobs/:id", requireAuth, (req, res) => {
    const intervalMinutes = parseScheduleIntervalMinutes((req.body as { intervalMinutes?: number }).intervalMinutes);
    if (intervalMinutes === null) {
      res.status(400).json({ error: "intervalMinutes is required." });
      return;
    }
    const schedules: Record<string, { setting: keyof AppSettings; unitMinutes: number; intervalMs: (value: number) => number }> = {
      "session-check": { setting: "sessionPollIntervalMinutes", unitMinutes: 1, intervalMs: (value) => value * 60 * 1000 },
      "tautulli-session-check": { setting: "tautulliSessionPollIntervalMinutes", unitMinutes: 1, intervalMs: (value) => value * 60 * 1000 },
      "history-import": { setting: "historyImportIntervalHours", unitMinutes: 60, intervalMs: (value) => value * 60 * 60 * 1000 },
      "full-history-reconcile": { setting: "fullHistoryReconcileIntervalDays", unitMinutes: 24 * 60, intervalMs: (value) => value * 24 * 60 * 60 * 1000 },
      "rolling-reconcile": { setting: "rollingReconcileIntervalHours", unitMinutes: 60, intervalMs: (value) => value * 60 * 60 * 1000 },
      "sonarr-library-refresh": { setting: "sonarrLibraryRefreshIntervalHours", unitMinutes: 60, intervalMs: (value) => value * 60 * 60 * 1000 },
      "recommendation-refresh": { setting: "recommendationRefreshIntervalHours", unitMinutes: 60, intervalMs: (value) => value * 60 * 60 * 1000 },
      "new-show-triage": { setting: "newShowTriageIntervalMinutes", unitMinutes: 1, intervalMs: (value) => value * 60 * 1000 },
    };
    const jobId = String(req.params.id);
    const schedule = schedules[jobId];
    if (!schedule) {
      res.status(400).json({ error: "This job schedule cannot be edited." });
      return;
    }
    const configuredValue = scheduleIntervalValueInUnit(intervalMinutes, schedule.unitMinutes);
    if (configuredValue === null) {
      res.status(400).json({ error: "intervalMinutes must align with this job's configured unit." });
      return;
    }
    db.updateAppSettings({ [schedule.setting]: configuredValue } as Partial<AppSettings>);
    scheduler?.updateJob(jobId, { intervalMs: schedule.intervalMs(configuredValue) });
    res.json({ updated: true });
  });

  app.get("/api/dashboard", requireAuth, work.handler(async (_req, res) => {
    res.json(await services.buildDashboard(scheduler?.listJobs() ?? []));
  }));

  app.get("/api/users", requireAuth, work.handler(async (_req, res) => {
    res.json({ users: await services.listUsers() });
  }));
  app.get("/api/users/unmapped-tautulli", requireAuth, (_req, res) => {
    res.json({ users: services.listUnmappedTautulliUsers() });
  });
  app.post("/api/users/:id/tautulli", requireAuth, (req, res) => {
    const id = Number(req.params.id);
    const tautulliUserId = typeof req.body?.tautulliUserId === "string" ? req.body.tautulliUserId.trim() : "";
    const tautulliUsername = typeof req.body?.tautulliUsername === "string" ? req.body.tautulliUsername.trim() || null : null;
    if (!Number.isInteger(id) || id <= 0 || !tautulliUserId) {
      res.status(400).json({ error: "A valid user and Tautulli user ID are required." });
      return;
    }
    if (!db.getUser(id)) {
      res.status(404).json({ error: "User not found." });
      return;
    }
    try {
      res.json(services.mapTautulliUser(id, tautulliUserId, tautulliUsername));
    } catch (error) {
      if (error instanceof Error && error.message === "Tautulli user mapping conflict") {
        res.status(409).json({ error: "That Pacearr user already has a different Tautulli user mapped." });
        return;
      }
      if (error instanceof Error && error.message === "Tautulli identity already mapped") {
        res.status(409).json({ error: "That Tautulli user is already mapped to another Pacearr user." });
        return;
      }
      if (error instanceof Error && error.message.includes("UNIQUE constraint failed")) {
        res.status(409).json({ error: "That Tautulli user is already mapped to another Pacearr user." });
        return;
      }
      throw error;
    }
  });
  app.post("/api/users/discover", requireAuth, work.handler(async (_req, res) => {
    const discovered = await services.discoverPlexUsers();
    logger.info("Plex user discovery requested", { users: discovered.length });
    // discoverPlexUsers returns the raw UserRecord shape; the client needs the
    // UserListItem shape (activeShowCount, lastWatchedAt) it renders. Re-fetch through
    // listUsers rather than adding those fields to discovery's own return, so there is
    // one place that computes per-user activity.
    res.json({ users: await services.listUsers() });
  }));
  app.get("/api/users/:id/shows", requireAuth, (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      res.status(400).json({ error: "id must be a positive integer." });
      return;
    }
    res.json({ shows: services.listShowsDrivenByUser(id) });
  });
  app.patch("/api/users/:id", requireAuth, (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      res.status(400).json({ error: "id must be a positive integer." });
      return;
    }
    // Coercing an absent field with Boolean(undefined) would send `enabled: false` to
    // updateUser on every call, including a body that never mentioned it — silently
    // disabling the user instead of leaving them as they were. Only pass `enabled`
    // through when the request actually included it, so updateUser's own
    // patch.enabled ?? current.enabled can do its job. And Boolean(value) on a value
    // that IS present would accept any truthy non-boolean ("no", {}, ...) as true, so a
    // present field must be an actual boolean rather than merely coerced.
    const body = req.body as { enabled?: unknown; tautulliUsername?: unknown };
    if (body.enabled !== undefined && typeof body.enabled !== "boolean") {
      res.status(400).json({ error: "enabled must be a boolean." });
      return;
    }
    if (body.tautulliUsername !== undefined && typeof body.tautulliUsername !== "string" && body.tautulliUsername !== null) {
      res.status(400).json({ error: "tautulliUsername must be a string or null." });
      return;
    }
    if (!db.getUser(id)) {
      res.status(404).json({ error: "User not found." });
      return;
    }
    const patch: Partial<Pick<UserRecord, "enabled" | "tautulliUsername">> = {
      ...(body.enabled !== undefined ? { enabled: body.enabled } : {}),
      ...(body.tautulliUsername !== undefined ? { tautulliUsername: body.tautulliUsername?.trim() || null } : {}),
    };
    const user = db.updateUser(id, patch);
    logger.info("User settings updated", { userId: user.id, enabled: user.enabled });
    res.json({ user });
  });

  app.get("/api/shows", requireAuth, work.handler(async (req, res) => {
    const refreshing = isAnyJobRunning("sonarr-library-refresh", "recommendation-refresh");
    if (!db.getSonarrLibraryCache() && !refreshing) scheduler?.runNow("sonarr-library-refresh");
    res.json({
      shows: services.listShows({
        enrolledOnly: req.query.enrolled === "true",
        query: typeof req.query.query === "string" ? req.query.query : undefined,
      }),
      generatedAt: db.getSonarrLibraryCache()?.generatedAt ?? null,
      refreshing: refreshing || !db.getSonarrLibraryCache(),
    });
  }));
  app.post("/api/shows/refresh", requireAuth, (_req, res) => {
    const alreadyRunning = isAnyJobRunning("sonarr-library-refresh");
    res.json({ triggered: alreadyRunning ? false : scheduler?.runNow("sonarr-library-refresh") ?? false });
  });
  app.get("/api/shows/:seriesId", requireAuth, work.handler(async (req, res) => {
    res.json(await services.getShowDetail(Number(req.params.seriesId)));
  }));
  app.post("/api/shows/:seriesId/enroll", requireAuth, work.handler(async (req, res) => {
    const options = {
      applyBaseline: req.body.applyBaseline !== false,
      importHistory: req.body.importHistory !== false,
    };
    const enrollment = await services.beginEnrollment(Number(req.params.seriesId), options);
    res.json({ ok: true, message: `Enrolled ${enrollment.rolling.title}. Setup continues in the background.`, rollingShowId: enrollment.rolling.id });
    void work.track(services.completeEnrollment(enrollment.series, enrollment.rolling, enrollment.operation, options).catch((error) => {
      logger.error("Enrollment setup failed after show was enrolled", {
        seriesId: enrollment.series.id,
        rollingShowId: enrollment.rolling.id,
        title: enrollment.rolling.title,
        error: error instanceof Error ? error.message : String(error),
      });
    }));
  }));
  app.get("/api/recommendations", requireAuth, work.handler(async (req, res) => {
    const refreshing = isAnyJobRunning("sonarr-library-refresh", "recommendation-refresh");
    if (!db.getRecommendationCache() && !refreshing) scheduler?.runNow(recommendationRefreshTargetId());
    res.json(services.listRecommendations(req.query.includeIgnored === "true", refreshing || !db.getRecommendationCache()));
  }));
  app.post("/api/recommendations/refresh", requireAuth, (_req, res) => {
    res.json({ triggered: runRecommendationRefreshNow() });
  });
  app.post("/api/recommendations/:seriesId/ignore", requireAuth, work.handler(async (req, res) => {
    const title = typeof req.body.title === "string" ? req.body.title.trim() : "";
    if (!title) {
      res.status(400).json({ error: "A show title is required." });
      return;
    }
    if (!(await services.ignoreRecommendation(Number(req.params.seriesId), title))) {
      res.status(409).json({ error: "An enrolled show cannot be ignored." });
      return;
    }
    res.json({ ok: true });
  }));
  app.delete("/api/recommendations/:seriesId/ignore", requireAuth, work.handler(async (req, res) => {
    await services.unignoreRecommendation(Number(req.params.seriesId));
    res.json({ ok: true });
  }));
  app.post("/api/rolling-shows/:id/reset", requireAuth, work.handler(async (req, res) => {
    res.json(await services.resetShow(Number(req.params.id)));
  }));
  app.post("/api/rolling-shows/:id/seasons/:season/expansion", requireAuth, work.handler(async (req, res) => {
    res.json(await services.expandSeasonManually(Number(req.params.id), Number(req.params.season)));
  }));
  app.post("/api/rolling-shows/:id/seasons/:season/exclusion", requireAuth, work.handler(async (req, res) => {
    res.json(await services.setSeasonExcluded(Number(req.params.id), Number(req.params.season), true));
  }));
  app.delete("/api/rolling-shows/:id/seasons/:season/exclusion", requireAuth, work.handler(async (req, res) => {
    res.json(await services.setSeasonExcluded(Number(req.params.id), Number(req.params.season), false));
  }));
  app.post("/api/rolling-shows/:id/seasons/:season/episodes/:episode/exclusion", requireAuth, work.handler(async (req, res) => {
    res.json(await services.setEpisodeExcluded(Number(req.params.id), Number(req.params.season), Number(req.params.episode), true));
  }));
  app.delete("/api/rolling-shows/:id/seasons/:season/episodes/:episode/exclusion", requireAuth, work.handler(async (req, res) => {
    res.json(await services.setEpisodeExcluded(Number(req.params.id), Number(req.params.season), Number(req.params.episode), false));
  }));
  app.delete("/api/rolling-shows/:id", requireAuth, work.handler(async (req, res) => {
    const result = await services.removeShow(Number(req.params.id));
    if (result.ok) runRecommendationRefreshNow();
    res.json(result);
  }));

  // Manual job triggers live at /api/settings/jobs/:id/run, which is what Settings → Jobs
  // calls. The parallel /api/jobs/* endpoints that used to back the Dashboard's quick
  // actions are gone with those buttons — they had no remaining callers, and two routes
  // for one action is how they drift apart.

  app.get("/api/history", requireAuth, (req, res) => {
    const requestedPage = Math.floor(Number(req.query.page));
    const requestedPageSize = Math.floor(Number(req.query.pageSize));
    const page = Number.isFinite(requestedPage) ? Math.max(1, requestedPage) : 1;
    const pageSize = Number.isFinite(requestedPageSize) ? Math.min(100, Math.max(1, requestedPageSize)) : 10;
    const requestedLevel = String(req.query.level ?? "all");
    // No code path writes an error-level history event — every addHistory call uses info
    // or warn — so "error" is deliberately not an accepted level here either.
    const level = requestedLevel === "info" || requestedLevel === "warn" ? requestedLevel : undefined;
    const category = isHistoryCategory(req.query.category) ? req.query.category : undefined;
    const { results, total } = db.listHistoryPaginated({ page, pageSize, level, category });

    res.json({
      results,
      pageInfo: {
        page,
        pageSize,
        pages: Math.max(1, Math.ceil(total / pageSize)),
        total,
      },
    });
  });
  app.get("/api/settings/about", requireAuth, (_req, res) => res.json({
    version: APP_VERSION,
    buildChannel: BUILD_CHANNEL,
    commitSha: BUILD_COMMIT,
    nodeVersion: process.version,
    platform: process.platform,
    dataDir: config.dataDir,
    tz: process.env.TZ ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
  }));
  app.get("/api/health", (_req, res) => res.json({ ok: true, uptime: process.uptime() }));

  const clientDir = path.resolve(process.cwd(), "dist/client");
  app.use("/images", requireAuth, express.static(imageCache.publicDir, { maxAge: "30d", immutable: true }));
  app.use("/images", (_req, res) => res.sendStatus(404));
  // Vite content-hashes every filename under /assets, so a build's output never collides
  // with a previous one — safe to cache for as long as a browser will keep it. Everything
  // else in dist/client (notably index.html, which names the current asset hashes and must
  // always revalidate) keeps the conservative default below.
  app.use("/assets", express.static(path.join(clientDir, "assets"), { maxAge: "1y", immutable: true }));
  app.use(express.static(clientDir, { maxAge: "1h" }));
  app.get(/.*/, (_req, res) => res.sendFile(path.join(clientDir, "index.html")));

  app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (error instanceof CredentialStorageError) {
      logger.warn(error.message);
      res.status(500).json({ error: error.message });
      return;
    }
    if (error instanceof IntegrationUrlError) {
      res.status(400).json({ error: error.message });
      return;
    }
    if (error instanceof SyntaxError && "type" in error && error.type === "entity.parse.failed") {
      res.status(400).json({ error: "Request body must be valid JSON." });
      return;
    }
    const id = crypto.randomUUID();
    logger.error("Request failed", { id, error: error instanceof Error ? error.message : String(error), stack: error instanceof Error ? error.stack : undefined });
    res.status(500).json({ error: error instanceof Error ? error.message : String(error), id });
  });

  return { app, db, logger, services, work, stopAcceptingWork: () => { stopping = true; } };
}
