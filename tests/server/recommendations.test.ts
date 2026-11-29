import assert from "node:assert/strict";
import crypto from "node:crypto";
import Database from "better-sqlite3";
import test from "node:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { PacearrDatabase } from "../../src/server/db/index.js";
import { ImageCacheService } from "../../src/server/image-cache.js";
import { PacearrServices } from "../../src/server/services.js";
import type { Logger } from "../../src/server/logger.js";
import type { RuntimeConfig } from "../../src/server/config.js";
import type { SonarrEpisode, SonarrEpisodeFile, SonarrSeries } from "../../src/shared/types.js";

function silentLogger(): Logger {
  return { debug() {}, info() {}, warn() {}, error() {} } as unknown as Logger;
}

function createHarness(logger: Logger = silentLogger()) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "pacearr-recommend-test-"));
  const config: RuntimeConfig = {
    port: 9302,
    dataDir: dir,
    sessionCookieName: "pacearr_test",
    sessionTtlMs: 1000,
    logLevel: "error",
  };
  const db = new PacearrDatabase(config);
  const imageCache = new ImageCacheService(dir, logger);
  const services = new PacearrServices(db, logger, imageCache, dir);
  db.saveSonarrSettings({ baseUrl: "http://sonarr:8989", apiKey: "secret" });
  db.updateAppSettings({ recommendationMinimumSavingsGb: 0 });
  return { db, services, dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

function jsonResponse(body: unknown) {
  return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
}

function sourceIdentityScope(secret: string, ...connectionValues: string[]) {
  return crypto.scryptSync(JSON.stringify(connectionValues), secret, 16).toString("hex");
}

function emptyPlexHistoryXml() {
  return new Response('<?xml version="1.0"?><MediaContainer size="0"></MediaContainer>', {
    status: 200,
    headers: { "content-type": "application/xml" },
  });
}

function installFetchStub(routes: {
  series?: SonarrSeries[];
  seriesById?: Record<number, SonarrSeries>;
  episodesBySeries?: Record<number, SonarrEpisode[]>;
  episodeFilesBySeries?: Record<number, SonarrEpisodeFile[]>;
  episodeFileErrorsBySeries?: Record<number, string>;
  plexHistoryXml?: string;
  plexMetadataXml?: string;
  plexMetadataNotFound?: string[];
  plexMetadataErrorKeys?: string[];
  plexTitleSearchXml?: string;
  tautulliHistory?: unknown[];
  tautulliInstallId?: string | null;
  tautulliMetadata?: unknown;
  tautulliMetadataError?: boolean;
  tautulliMetadataNotFound?: string[];
  tautulliMetadataErrorKeys?: string[];
  tautulliPlexServerId?: string;
  requests?: Array<{ method: string; pathname: string; search?: string; body?: string }>;
}) {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    routes.requests?.push({ method: (init?.method ?? "GET").toUpperCase(), pathname: url.pathname, search: url.search, body: typeof init?.body === "string" ? init.body : undefined });
    if (url.hostname.startsWith("plex") && url.pathname === "/status/sessions/history/all") {
      return routes.plexHistoryXml
        ? new Response(routes.plexHistoryXml, { status: 200, headers: { "content-type": "application/xml" } })
        : emptyPlexHistoryXml();
    }
    if (url.hostname.startsWith("plex") && url.pathname.startsWith("/library/metadata/")) {
      if (routes.plexMetadataNotFound?.includes(url.pathname.split("/").pop()!)) return new Response("Not Found", { status: 404, statusText: "Not Found" });
      if (routes.plexMetadataErrorKeys?.includes(url.pathname.split("/").pop()!)) return new Response("Internal Server Error", { status: 500, statusText: "Internal Server Error" });
      return new Response(routes.plexMetadataXml ?? '<?xml version="1.0"?><MediaContainer size="0"></MediaContainer>', { status: 200, headers: { "content-type": "application/xml" } });
    }
    if (url.hostname.startsWith("plex") && url.pathname.startsWith("/library/sections/") && url.pathname.endsWith("/all")) {
      return new Response(routes.plexTitleSearchXml ?? '<?xml version="1.0"?><MediaContainer size="0"></MediaContainer>', { status: 200, headers: { "content-type": "application/xml" } });
    }
    if (url.hostname.startsWith("tautulli") && url.pathname === "/api/v2" && url.searchParams.get("cmd") === "get_settings") {
      return jsonResponse({ response: { result: "success", data: { pms_uuid: routes.tautulliInstallId === undefined ? "tautulli-install" : routes.tautulliInstallId, pms_identifier: routes.tautulliPlexServerId ?? "plex-id" } } });
    }
    if (url.hostname.startsWith("tautulli") && url.pathname === "/api/v2" && url.searchParams.get("cmd") === "get_history") {
      return jsonResponse({ response: { result: "success", data: { data: routes.tautulliHistory ?? [] } } });
    }
    if (url.hostname.startsWith("tautulli") && url.pathname === "/api/v2" && url.searchParams.get("cmd") === "get_metadata") {
      const ratingKey = url.searchParams.get("rating_key")!;
      if (routes.tautulliMetadataNotFound?.includes(ratingKey)) {
        return new Response(JSON.stringify({ response: { result: "error", message: `Unable to retrieve metadata for rating_key '${ratingKey}'`, data: {} } }), { status: 400, statusText: "Bad Request", headers: { "content-type": "application/json" } });
      }
      if (routes.tautulliMetadataError || routes.tautulliMetadataErrorKeys?.includes(ratingKey)) return new Response(JSON.stringify({ response: { result: "error", message: "unavailable" } }), { status: 503, headers: { "content-type": "application/json" } });
      return jsonResponse({ response: { result: "success", data: routes.tautulliMetadata ?? {} } });
    }
    if (url.pathname === "/api/v3/series") return jsonResponse(routes.series ?? []);
    const byIdMatch = url.pathname.match(/^\/api\/v3\/series\/(\d+)$/);
    if (byIdMatch) {
      const series = routes.seriesById?.[Number(byIdMatch[1])];
      if (series) return jsonResponse(series);
    }
    if (url.pathname === "/api/v3/episode") {
      const seriesId = Number(url.searchParams.get("seriesId"));
      return jsonResponse(routes.episodesBySeries?.[seriesId] ?? []);
    }
    if (url.pathname === "/api/v3/episodefile") {
      const seriesId = Number(url.searchParams.get("seriesId"));
      const error = routes.episodeFileErrorsBySeries?.[seriesId];
      if (error) return new Response(JSON.stringify({ message: error }), { status: 404, headers: { "content-type": "application/json" } });
      return jsonResponse(routes.episodeFilesBySeries?.[seriesId] ?? []);
    }
    if ((init?.method ?? "GET").toUpperCase() !== "GET") return jsonResponse({});
    throw new Error(`Unhandled fetch in test: ${url.toString()}`);
  }) as typeof fetch;
  return () => { globalThis.fetch = originalFetch; };
}

test("stored watch events are not associated by title alone during history import", async () => {
  const { db, services, cleanup } = createHarness();
  db.savePlexSettings({ serverUrl: "http://plex:32400", machineIdentifier: "plex-id", token: "tok" });
  const theWire: SonarrSeries = { id: 700, title: "The Wire", year: 2002, seasons: [] };
  const restoreFetch = installFetchStub({ series: [theWire] });
  try {
    const stored = db.insertWatchEvent({
      source: "plex-history", sourceConnection: "plex-id",
      sourceEventId: "unmatched-1",
      userId: null,
      plexAccountId: "1",
      username: "alice",
      sonarrSeriesId: null,
      showTitle: "the wire",
      seasonNumber: 1,
      episodeNumber: 1,
      watchedAt: "2026-04-01T10:00:00.000Z",
      rawPayload: {},
    });
    assert.equal(stored.inserted, true);
    assert.equal(db.listUnmatchedWatchEvents().length, 1);

    await services.importHistory();

    assert.equal(db.listUnmatchedWatchEvents().length, 1);
  } finally {
    restoreFetch();
    cleanup();
  }
});

test("history import reuses the cached Sonarr library instead of fetching it again", async () => {
  const { db, services, cleanup } = createHarness();
  db.savePlexSettings({ serverUrl: "http://plex:32400", machineIdentifier: "plex-id", token: "tok" });
  const theWire: SonarrSeries = { id: 701, title: "The Wire", year: 2002, seasons: [] };
  db.saveSonarrLibraryCache([{ series: theWire, posterUrl: null }]);
  const requests: Array<{ method: string; pathname: string; body?: string }> = [];
  const restoreFetch = installFetchStub({ requests });
  try {
    await services.importHistory();

    assert.equal(requests.some((request) => request.pathname === "/api/v3/series"), false);
  } finally {
    restoreFetch();
    cleanup();
  }
});

test("Tautulli history resolves through its own rating-key metadata, not its title", async () => {
  const { db, services, cleanup } = createHarness();
  db.savePlexSettings({ serverUrl: "http://plex:32400", machineIdentifier: "plex-id", token: "tok" });
  db.saveTautulliSettings({ enabled: true, baseUrl: "http://tautulli:8181", apiKey: "secret" });
  const [viewer] = db.upsertUsers([{ plexUserId: "viewer", plexAccountId: "1", tautulliUserId: "7", username: "viewer", displayName: "Viewer", avatarUrl: null }]);
  const series: SonarrSeries = { id: 5810, title: "Gold Rush", tvdbId: 208111, imdbId: "tt1800864", seasons: [] };
  const restoreFetch = installFetchStub({
    series: [series],
    tautulliHistory: [{ reference_id: "tautulli-gold", user_id: 7, username: "viewer", user: "Viewer", grandparent_title: "Gold Rush: Alaska", parent_media_index: 16, media_index: 23, date: 1784220000, rating_key: "episode", grandparent_rating_key: "118306" }],
    tautulliMetadata: { guids: ["imdb://tt1800864", "tvdb://208111"] },
  });
  try {
    await services.importHistory();
    assert.deepEqual(db.listLatestUserProgressForSeries(5810).map((item) => item.userId), [viewer!.id]);
    assert.equal(db.getSourceIdentity("tautulli", `${sourceIdentityScope(db.getSessionSecret(), "http://tautulli:8181", "secret")}:rating:118306`)?.status, "resolved");
  } finally {
    restoreFetch();
    cleanup();
  }
});

test("history import continues with Tautulli when Plex is not configured", async () => {
  const { db, services, cleanup } = createHarness();
  db.saveTautulliSettings({ enabled: true, baseUrl: "http://tautulli:8181", apiKey: "secret" });
  db.upsertUsers([{ plexUserId: "viewer", plexAccountId: "1", tautulliUserId: "7", username: "viewer", displayName: "Viewer", avatarUrl: null }]);
  const series: SonarrSeries = { id: 5810, title: "Gold Rush", tvdbId: 208111, seasons: [] };
  const restoreFetch = installFetchStub({
    series: [series],
    tautulliHistory: [{ reference_id: "tautulli-without-plex", user_id: 7, username: "viewer", user: "Viewer", grandparent_title: "Gold Rush: Alaska", parent_media_index: 16, media_index: 23, date: 1784220000, rating_key: "episode", grandparent_rating_key: "118306" }],
    tautulliMetadata: { guids: ["tvdb://208111"] },
  });
  try {
    const result = await services.importHistory();

    assert.equal(result.ok, false);
    assert.equal(result.matched, 1);
    assert.match(result.errors?.[0] ?? "", /Plex is not configured/);
    assert.equal(db.listHistory(1)[0]?.action, "history.import");
  } finally {
    restoreFetch();
    cleanup();
  }
});

test("history import rejects a non-unique Sonarr external ID", async () => {
  const { db, services, cleanup } = createHarness();
  db.savePlexSettings({ serverUrl: "http://plex:32400", machineIdentifier: "plex-id", token: "tok" });
  db.saveTautulliSettings({ enabled: true, baseUrl: "http://tautulli:8181", apiKey: "secret" });
  db.upsertUsers([{ plexUserId: "viewer", plexAccountId: "1", tautulliUserId: "7", username: "viewer", displayName: "Viewer", avatarUrl: null }]);
  const restoreFetch = installFetchStub({
    series: [
      { id: 5810, title: "Gold Rush", tvdbId: 208111, seasons: [] },
      { id: 5811, title: "Different Gold Rush", tvdbId: 208111, seasons: [] },
    ],
    tautulliHistory: [{ reference_id: "duplicate-tvdb", user_id: 7, username: "viewer", user: "Viewer", grandparent_title: "Gold Rush: Alaska", parent_media_index: 16, media_index: 23, date: 1784220000, rating_key: "episode", grandparent_rating_key: "118306" }],
    tautulliMetadata: { guids: ["tvdb://208111"] },
  });
  try {
    const result = await services.importHistory();

    assert.equal(result.matched, 0);
    assert.equal(db.listUnmatchedWatchEvents().length, 1);
  } finally {
    restoreFetch();
    cleanup();
  }
});

test("history import rechecks a stale missing source identity", async () => {
  const { db, services, cleanup } = createHarness();
  db.savePlexSettings({ serverUrl: "http://plex:32400", machineIdentifier: "plex-id", token: "tok" });
  db.saveTautulliSettings({ enabled: true, baseUrl: "http://tautulli:8181", apiKey: "secret" });
  db.upsertUsers([{ plexUserId: "viewer", plexAccountId: "1", tautulliUserId: "7", username: "viewer", displayName: "Viewer", avatarUrl: null }]);
  const identityKey = `${sourceIdentityScope(db.getSessionSecret(), "http://tautulli:8181", "secret")}:rating:118306`;
  db.saveSourceIdentity("tautulli", identityKey, { status: "missing", tvdbId: null, imdbId: null }, new Date(Date.now() - 2 * 24 * 60 * 60 * 1_000).toISOString());
  assert.equal(db.getSourceIdentity("tautulli", identityKey)?.status, "missing");
  const series: SonarrSeries = { id: 5810, title: "Gold Rush", tvdbId: 208111, seasons: [] };
  const restoreFetch = installFetchStub({
    series: [series],
    tautulliHistory: [{ reference_id: "stale-missing", user_id: 7, username: "viewer", user: "Viewer", grandparent_title: "Gold Rush: Alaska", parent_media_index: 16, media_index: 23, date: 1784220000, rating_key: "episode", grandparent_rating_key: "118306" }],
    tautulliMetadata: { guids: ["tvdb://208111"] },
  });
  try {
    const result = await services.importHistory();

    assert.equal(result.matched, 1);
    assert.equal(db.getSourceIdentity("tautulli", identityKey)?.status, "resolved");
  } finally {
    restoreFetch();
    cleanup();
  }
});

test("history import stops source identity lookups after repeated metadata failures", async () => {
  const { db, services, cleanup } = createHarness();
  db.savePlexSettings({ serverUrl: "http://plex:32400", machineIdentifier: "plex-id", token: "tok" });
  db.saveTautulliSettings({ enabled: true, baseUrl: "http://tautulli:8181", apiKey: "secret" });
  const requests: Array<{ method: string; pathname: string; search?: string; body?: string }> = [];
  const restoreFetch = installFetchStub({
    requests,
    tautulliMetadataError: true,
    tautulliHistory: ["1", "2", "3", "4", "5"].map((grandparent_rating_key) => ({
      reference_id: `failure-${grandparent_rating_key}`,
      user_id: 7,
      username: "viewer",
      user: "Viewer",
      grandparent_title: "Unavailable Show",
      parent_media_index: 1,
      media_index: 1,
      date: 1784220000,
      rating_key: `episode-${grandparent_rating_key}`,
      grandparent_rating_key,
    })),
  });
  try {
    const result = await services.importHistory();

    assert.equal(result.unmatched, 5);
    assert.equal(requests.filter((request) => request.search?.includes("cmd=get_metadata")).length, 3);
  } finally {
    restoreFetch();
    cleanup();
  }
});

function tautulliHistoryRows(grandparentRatingKeys: string[]) {
  return grandparentRatingKeys.map((grandparent_rating_key, index) => ({
    reference_id: `event-${index}`,
    user_id: 7,
    username: "viewer",
    user: "Viewer",
    grandparent_title: `Show ${grandparent_rating_key}`,
    parent_media_index: 1,
    media_index: index + 1,
    date: 1784220000 + index,
    rating_key: `episode-${index}`,
    grandparent_rating_key,
  }));
}

function tautulliMetadataRequests(requests: Array<{ search?: string }>, ratingKey?: string) {
  return requests.filter((request) => request.search?.includes("cmd=get_metadata") && (!ratingKey || new URLSearchParams(request.search).get("rating_key") === ratingKey)).length;
}

test("deleted Tautulli shows do not stop identity lookups and are asked about once per job", async () => {
  const { db, services, cleanup } = createHarness();
  db.savePlexSettings({ serverUrl: "http://plex:32400", machineIdentifier: "plex-id", token: "tok" });
  db.saveTautulliSettings({ enabled: true, baseUrl: "http://tautulli:8181", apiKey: "secret" });
  db.upsertUsers([{ plexUserId: "viewer", plexAccountId: "1", tautulliUserId: "7", username: "viewer", displayName: "Viewer", avatarUrl: null }]);
  const series: SonarrSeries = { id: 5810, title: "Gold Rush", tvdbId: 208111, seasons: [] };
  // Four deleted shows ahead of a live one, the first with several watches (#208).
  const history = tautulliHistoryRows(["gone-1", "gone-1", "gone-2", "gone-3", "gone-4", "gone-1", "118306"]);
  const route = { series: [series], tautulliHistory: history, tautulliMetadata: { guids: ["tvdb://208111"] }, tautulliMetadataNotFound: ["gone-1", "gone-2", "gone-3", "gone-4"], plexMetadataNotFound: ["gone-1", "gone-2", "gone-3", "gone-4"] };
  const identityKey = (ratingKey: string) => `${sourceIdentityScope(db.getSessionSecret(), "http://tautulli:8181", "secret")}:rating:${ratingKey}`;
  const firstRequests: Array<{ method: string; pathname: string; search?: string; body?: string }> = [];
  const firstFetch = installFetchStub({ ...route, requests: firstRequests });
  try {
    const result = await services.importHistory();

    assert.equal(result.matched, 1);
    assert.equal(tautulliMetadataRequests(firstRequests, "gone-1"), 1);
    // Tautulli cannot tell a deleted show from a Plex failure, so Plex confirms it.
    assert.equal(firstRequests.filter((request) => request.pathname === "/library/metadata/gone-1").length, 1);
    assert.equal(tautulliMetadataRequests(firstRequests), 5);
    assert.equal(db.getSourceIdentity("tautulli", identityKey("gone-1")), null);
  } finally {
    firstFetch();
  }
  const secondRequests: Array<{ method: string; pathname: string; search?: string; body?: string }> = [];
  const secondFetch = installFetchStub({ ...route, requests: secondRequests });
  try {
    await services.reconcileFullHistory();

    // The next job asks again, so a show restored under the same key would match.
    assert.equal(tautulliMetadataRequests(secondRequests, "gone-1"), 1);
  } finally {
    secondFetch();
    cleanup();
  }
});

test("deleted Plex shows do not stop identity lookups and are asked about once per job", async () => {
  const { db, services, cleanup } = createHarness();
  db.savePlexSettings({ serverUrl: "http://plex:32400", machineIdentifier: "plex-id", token: "tok" });
  db.upsertUsers([{ plexUserId: "viewer", plexAccountId: "1", tautulliUserId: null, username: "viewer", displayName: "Viewer", avatarUrl: null }]);
  const series: SonarrSeries = { id: 5810, title: "Gold Rush", tvdbId: 208111, seasons: [] };
  const video = (ratingKey: string, index: number) => `<Video type="episode" grandparentTitle="Show ${ratingKey}" parentIndex="1" index="${index + 1}" viewedAt="${1784220000 + index}" historyKey="event-${index}" ratingKey="episode-${index}" grandparentRatingKey="${ratingKey}" accountID="1" user="viewer"/>`;
  const keys = ["gone-1", "gone-1", "gone-2", "gone-3", "gone-4", "118306"];
  const requests: Array<{ method: string; pathname: string; search?: string; body?: string }> = [];
  const restoreFetch = installFetchStub({
    series: [series],
    plexHistoryXml: `<?xml version="1.0"?><MediaContainer size="${keys.length}">${keys.map(video).join("")}</MediaContainer>`,
    plexMetadataXml: '<?xml version="1.0"?><MediaContainer><Directory><Guid id="tvdb://208111" /></Directory></MediaContainer>',
    plexMetadataNotFound: ["gone-1", "gone-2", "gone-3", "gone-4"],
    requests,
  });
  try {
    const result = await services.importHistory();

    assert.equal(result.matched, 1);
    assert.equal(requests.filter((request) => request.pathname === "/library/metadata/gone-1").length, 1);
    assert.equal(requests.filter((request) => request.pathname === "/library/metadata/118306").length, 1);
  } finally {
    restoreFetch();
    cleanup();
  }
});

function tautulliAmbiguousHarness() {
  const harness = createHarness();
  harness.db.savePlexSettings({ serverUrl: "http://plex:32400", machineIdentifier: "plex-id", token: "tok" });
  harness.db.saveTautulliSettings({ enabled: true, baseUrl: "http://tautulli:8181", apiKey: "secret" });
  harness.db.upsertUsers([{ plexUserId: "viewer", plexAccountId: "1", tautulliUserId: "7", username: "viewer", displayName: "Viewer", avatarUrl: null }]);
  return harness;
}

test("an item Tautulli cannot read still counts as a failed lookup when Plex fails too", async () => {
  const { services, cleanup } = tautulliAmbiguousHarness();
  const requests: Array<{ method: string; pathname: string; search?: string; body?: string }> = [];
  const keys = ["show-1", "show-2", "show-3", "show-4", "show-5"];
  // Tautulli gives the same answer when its own request to Plex fails (#208).
  const restoreFetch = installFetchStub({ requests, tautulliHistory: tautulliHistoryRows(keys), tautulliMetadataNotFound: keys, plexMetadataErrorKeys: keys });
  try {
    const result = await services.importHistory();

    assert.equal(result.unmatched, 5);
    assert.equal(tautulliMetadataRequests(requests), 3);
  } finally {
    restoreFetch();
    cleanup();
  }
});

test("an item Tautulli cannot read counts as a failed lookup when Tautulli reads a different Plex server", async () => {
  const { services, cleanup } = tautulliAmbiguousHarness();
  const requests: Array<{ method: string; pathname: string; search?: string; body?: string }> = [];
  const keys = ["show-1", "show-2", "show-3", "show-4", "show-5"];
  const restoreFetch = installFetchStub({ requests, tautulliHistory: tautulliHistoryRows(keys), tautulliMetadataNotFound: keys, plexMetadataNotFound: keys, tautulliPlexServerId: "another-plex" });
  try {
    await services.importHistory();

    // The rating keys belong to another server, so Pacearr's Plex is never asked.
    assert.equal(tautulliMetadataRequests(requests), 3);
    assert.equal(requests.some((request) => request.pathname.startsWith("/library/metadata/")), false);
  } finally {
    restoreFetch();
    cleanup();
  }
});

test("an item Tautulli cannot read is matched from Plex when Plex still has it", async () => {
  const { services, cleanup } = tautulliAmbiguousHarness();
  const restoreFetch = installFetchStub({
    series: [{ id: 5810, title: "Gold Rush", tvdbId: 208111, seasons: [] }],
    tautulliHistory: tautulliHistoryRows(["118306"]),
    tautulliMetadataNotFound: ["118306"],
    plexMetadataXml: '<?xml version="1.0"?><MediaContainer><Directory><Guid id="tvdb://208111" /></Directory></MediaContainer>',
  });
  try {
    const result = await services.importHistory();

    assert.equal(result.matched, 1);
  } finally {
    restoreFetch();
    cleanup();
  }
});

test("deleted shows between real metadata failures do not keep identity lookups running", async () => {
  const { db, services, cleanup } = createHarness();
  db.savePlexSettings({ serverUrl: "http://plex:32400", machineIdentifier: "plex-id", token: "tok" });
  db.saveTautulliSettings({ enabled: true, baseUrl: "http://tautulli:8181", apiKey: "secret" });
  const requests: Array<{ method: string; pathname: string; search?: string; body?: string }> = [];
  const restoreFetch = installFetchStub({
    requests,
    series: [{ id: 5810, title: "Gold Rush", tvdbId: 208111, seasons: [] }],
    tautulliHistory: tautulliHistoryRows(["gone-1", "down-1", "gone-2", "down-2", "gone-3", "down-3", "118306"]),
    tautulliMetadata: { guids: ["tvdb://208111"] },
    tautulliMetadataNotFound: ["gone-1", "gone-2", "gone-3"],
    plexMetadataNotFound: ["gone-1", "gone-2", "gone-3"],
    tautulliMetadataErrorKeys: ["down-1", "down-2", "down-3"],
  });
  try {
    const result = await services.importHistory();

    assert.equal(result.matched, 0);
    assert.equal(tautulliMetadataRequests(requests), 6);
    assert.equal(tautulliMetadataRequests(requests, "118306"), 0);
  } finally {
    restoreFetch();
    cleanup();
  }
});

test("history import rechecks a reused Tautulli rating key after its connection changes", async () => {
  const { db, services, cleanup } = createHarness();
  db.savePlexSettings({ serverUrl: "http://plex:32400", machineIdentifier: "plex-id", token: "tok" });
  const series: SonarrSeries = { id: 5810, title: "Gold Rush", tvdbId: 208111, seasons: [] };
  const history = [{ reference_id: "reused-rating-key", user_id: 7, username: "viewer", user: "Viewer", grandparent_title: "Gold Rush: Alaska", parent_media_index: 16, media_index: 23, date: 1784220000, rating_key: "episode", grandparent_rating_key: "118306" }];
  db.saveTautulliSettings({ enabled: true, baseUrl: "http://tautulli-one:8181", apiKey: "first-secret" });
  const firstFetch = installFetchStub({ series: [series], tautulliHistory: history, tautulliMetadata: { guids: ["tvdb://208111"] } });
  try {
    await services.importHistory();
  } finally {
    firstFetch();
  }
  db.saveTautulliSettings({ enabled: true, baseUrl: "http://tautulli-two:8181", apiKey: "second-secret" });
  services.invalidateSourceIdentityScope("tautulli");
  const requests: Array<{ method: string; pathname: string; search?: string; body?: string }> = [];
  const secondFetch = installFetchStub({ series: [series], tautulliHistory: history, tautulliMetadata: { guids: ["tvdb://208111"] }, requests });
  try {
    await services.reconcileFullHistory();

    assert.equal(requests.filter((request) => request.search?.includes("cmd=get_metadata")).length, 1);
  } finally {
    secondFetch();
    cleanup();
  }
});

test("history import rechecks a reused Plex rating key after its connection changes", async () => {
  const { db, services, cleanup } = createHarness();
  const series: SonarrSeries = { id: 5810, title: "Gold Rush", tvdbId: 208111, seasons: [] };
  const history = `<?xml version="1.0"?><MediaContainer size="1"><Video type="episode" grandparentTitle="Gold Rush: Alaska" parentIndex="16" index="23" viewedAt="1784220000" historyKey="reused-rating-key" ratingKey="episode" grandparentRatingKey="118306" accountID="1" user="viewer"/></MediaContainer>`;
  const metadata = '<?xml version="1.0"?><MediaContainer><Directory><Guid id="tvdb://208111" /></Directory></MediaContainer>';
  db.savePlexSettings({ serverUrl: "http://plex-one:32400", machineIdentifier: "plex-one", token: "first-token" });
  const firstFetch = installFetchStub({ series: [series], plexHistoryXml: history, plexMetadataXml: metadata });
  try {
    await services.importHistory();
  } finally {
    firstFetch();
  }
  db.savePlexSettings({ serverUrl: "http://plex-two:32400", machineIdentifier: "plex-two", token: "second-token" });
  services.invalidateSourceIdentityScope("plex");
  const requests: Array<{ method: string; pathname: string; search?: string; body?: string }> = [];
  const secondFetch = installFetchStub({ series: [series], plexHistoryXml: history, plexMetadataXml: metadata, requests });
  try {
    await services.reconcileFullHistory();

    assert.equal(requests.filter((request) => request.pathname === "/library/metadata/118306").length, 1);
  } finally {
    secondFetch();
    cleanup();
  }
});

test("sparse Plex history resolves through candidate metadata, not its title", async () => {
  const { db, services, cleanup } = createHarness();
  db.savePlexSettings({ serverUrl: "http://plex:32400", machineIdentifier: "plex-id", token: "tok" });
  db.upsertUsers([{ plexUserId: "viewer", plexAccountId: "1", tautulliUserId: null, username: "viewer", displayName: "Viewer", avatarUrl: null }]);
  const series: SonarrSeries = { id: 5810, title: "Gold Rush", tvdbId: 208111, seasons: [] };
  const history = '<?xml version="1.0"?><MediaContainer size="1"><Video type="episode" grandparentTitle="Gold Rush: Alaska" parentIndex="16" index="23" viewedAt="1784220000" historyKey="sparse-title" ratingKey="episode" librarySectionID="5" accountID="1" user="viewer"/></MediaContainer>';
  const requests: Array<{ method: string; pathname: string; search?: string; body?: string }> = [];
  const restoreFetch = installFetchStub({
    series: [series],
    plexHistoryXml: history,
    plexTitleSearchXml: '<?xml version="1.0"?><MediaContainer><Directory type="show" ratingKey="118306" title="Gold Rush: Alaska" /></MediaContainer>',
    plexMetadataXml: '<?xml version="1.0"?><MediaContainer><Directory><Guid id="tvdb://208111" /></Directory></MediaContainer>',
    requests,
  });
  try {
    const result = await services.importHistory();

    assert.equal(requests.some((request) => request.pathname === "/library/sections/5/all"), true);
    assert.equal(requests.some((request) => request.pathname === "/library/metadata/118306"), true);
    assert.equal(result.matched, 1);
    assert.equal(db.listUnmatchedWatchEvents().length, 0);
  } finally {
    restoreFetch();
    cleanup();
  }
});

test("sparse Plex history leaves ambiguous title-search candidates unmatched", async () => {
  const { db, services, cleanup } = createHarness();
  db.savePlexSettings({ serverUrl: "http://plex:32400", machineIdentifier: "plex-id", token: "tok" });
  const series: SonarrSeries = { id: 5810, title: "Gold Rush", tvdbId: 208111, seasons: [] };
  const history = '<?xml version="1.0"?><MediaContainer size="1"><Video type="episode" grandparentTitle="Gold Rush: Alaska" parentIndex="16" index="23" viewedAt="1784220000" historyKey="ambiguous-title" ratingKey="episode" librarySectionID="5" accountID="1" user="viewer"/></MediaContainer>';
  const requests: Array<{ method: string; pathname: string; search?: string; body?: string }> = [];
  const restoreFetch = installFetchStub({
    series: [series],
    plexHistoryXml: history,
    plexTitleSearchXml: '<?xml version="1.0"?><MediaContainer><Directory type="show" ratingKey="118306" title="Gold Rush: Alaska" /><Directory type="show" ratingKey="118307" title="Gold Rush: Alaska" /></MediaContainer>',
    requests,
  });
  try {
    const result = await services.importHistory();

    assert.equal(result.matched, 0);
    assert.equal(db.listUnmatchedWatchEvents().length, 1);
    assert.equal(requests.some((request) => request.pathname.startsWith("/library/metadata/")), false);
  } finally {
    restoreFetch();
    cleanup();
  }
});

test("history import batches events outside the activity window while still applying rolling logic to recent ones", async () => {
  const { db, services, cleanup } = createHarness();
  db.savePlexSettings({ serverUrl: "http://plex:32400", machineIdentifier: "plex-id", token: "tok" });
  db.updateAppSettings({ dryRun: false, viewerActivityWindowDays: 30 });
  const [user] = db.upsertUsers([{ plexUserId: "plex-batch", plexAccountId: "1", tautulliUserId: null, username: "batchuser", displayName: "Batch User", avatarUrl: null }]);
  db.updateUser(user!.id, { enabled: true });

  const series: SonarrSeries = {
    id: 950,
    title: "Rolling Test",
    tvdbId: 9500,
    monitored: true,
    monitorNewItems: "none",
    seasons: [{ seasonNumber: 1, monitored: true }, { seasonNumber: 2, monitored: false }],
  };
  const episodes: SonarrEpisode[] = [
    { id: 9501, seriesId: 950, seasonNumber: 1, episodeNumber: 1, monitored: true, hasFile: true, episodeFileId: 95001 },
    { id: 9502, seriesId: 950, seasonNumber: 2, episodeNumber: 1, monitored: false, hasFile: true, episodeFileId: 95003 },
  ];
  db.upsertRollingShow(series);

  const recentUnix = Math.floor((Date.now() - 1 * 24 * 60 * 60 * 1000) / 1000);
  const oldUnix = Math.floor((Date.now() - 60 * 24 * 60 * 60 * 1000) / 1000);
  const plexHistoryXml = `<?xml version="1.0"?>
    <MediaContainer size="2">
      <Video type="episode" grandparentTitle="Rolling Test" parentIndex="1" index="1" viewedAt="${recentUnix}" historyKey="hk-recent" ratingKey="rk-recent" grandparentRatingKey="grk" accountID="1" user="batchuser"/>
      <Video type="episode" grandparentTitle="Rolling Test" parentIndex="2" index="1" viewedAt="${oldUnix}" historyKey="hk-old" ratingKey="rk-old" grandparentRatingKey="grk" accountID="1" user="batchuser"/>
    </MediaContainer>`;
  const restoreFetch = installFetchStub({
    series: [series],
    seriesById: { 950: series },
    episodesBySeries: { 950: episodes },
    episodeFilesBySeries: { 950: [] },
    plexHistoryXml,
    plexMetadataXml: '<?xml version="1.0"?><MediaContainer><Directory><Guid id="tvdb://9500" /></Directory></MediaContainer>',
  });
  try {
    const result = await services.importHistory();

    assert.equal(result.ok, true);
    assert.equal(result.processed, 2);
    assert.equal(result.imported, 2);
    assert.equal(result.matched, 2);
    assert.equal(result.unmatched, 0);

    // The recent event (S1E1) went through the Sonarr-touching path and expanded
    // season 1. The old event (S2E1) was routed to the batched insert-only path and
    // must not have triggered any rolling logic - season 2 stays un-expanded.
    const rolling = db.getRollingShowBySeriesId(950);
    assert.deepEqual(rolling?.expandedSeasons, [1]);

    const stored = db.listLatestUserProgressForSeries(950);
    assert.equal(stored.length, 1);
    assert.equal(stored[0]?.seasonNumber, 1);
  } finally {
    restoreFetch();
    cleanup();
  }
});

test("history import moves a Tautulli event to the later date of a resumed play and applies it as a new watch", async () => {
  const { db, services, cleanup } = createHarness();
  db.saveTautulliSettings({ enabled: true, baseUrl: "http://tautulli:8181", apiKey: "secret" });
  db.updateAppSettings({ dryRun: false, viewerActivityWindowDays: 30 });
  const [viewer] = db.upsertUsers([{ plexUserId: "viewer", plexAccountId: "1", tautulliUserId: "7", username: "viewer", displayName: "Viewer", avatarUrl: null }]);
  db.updateUser(viewer!.id, { enabled: true });
  const series: SonarrSeries = {
    id: 970,
    title: "Resumed Show",
    tvdbId: 9700,
    monitored: true,
    monitorNewItems: "none",
    seasons: [{ seasonNumber: 1, monitored: true }, { seasonNumber: 2, monitored: false }],
  };
  const episodes: SonarrEpisode[] = [
    { id: 9701, seriesId: 970, seasonNumber: 1, episodeNumber: 1, monitored: true, hasFile: true, episodeFileId: 97001 },
    { id: 9702, seriesId: 970, seasonNumber: 2, episodeNumber: 1, monitored: false, hasFile: true, episodeFileId: 97002 },
  ];
  const rolling = db.upsertRollingShow(series);
  const firstPlay = Math.floor((Date.now() - 60 * 24 * 60 * 60 * 1000) / 1000);
  const resumed = Math.floor((Date.now() - 1 * 24 * 60 * 60 * 1000) / 1000);
  // Tautulli reports the merged play under the first play's reference ID, dated by its latest play.
  const play = (date: number, userId = 7) => ({ reference_id: "102506", user_id: userId, username: "viewer", user: "Viewer", grandparent_title: "Resumed Show", parent_media_index: 2, media_index: 1, date, rating_key: "episode", grandparent_rating_key: "970" });
  const importWith = async (history: unknown[], full = false) => {
    const restoreFetch = installFetchStub({
      series: [series],
      seriesById: { 970: series },
      episodesBySeries: { 970: episodes },
      episodeFilesBySeries: { 970: [] },
      tautulliHistory: history,
      tautulliMetadata: { guids: ["tvdb://9700"] },
    });
    try { return full ? await services.reconcileFullHistory() : await services.importHistory(); } finally { restoreFetch(); }
  };
  const latestWatch = () => db.listLatestWatchProgressForUser(viewer!.id).map((item) => item.watchedAt);
  const progressAt = () => db.listProgressForShow(rolling.id).map((item) => item.lastWatchedAt);
  try {
    await importWith([play(firstPlay)]);
    assert.deepEqual(latestWatch(), [new Date(firstPlay * 1000).toISOString()]);
    assert.deepEqual(db.getRollingShowBySeriesId(970)?.expandedSeasons, [], "an unfinished play outside the activity window expands nothing");

    // The viewer finishes the episode weeks later; the incremental read resumes from the
    // first play's date and sees the same reference ID with the later date.
    const result = await importWith([play(resumed)]);
    assert.equal(result.imported, 0);
    assert.equal(db.countWatchEvents(), 1);
    assert.deepEqual(latestWatch(), [new Date(resumed * 1000).toISOString()]);
    assert.deepEqual(progressAt(), [new Date(resumed * 1000).toISOString()]);
    assert.deepEqual(db.getRollingShowBySeriesId(970)?.expandedSeasons, [2], "the resumed play inside the window is applied as a new watch");
    assert.equal(db.getHistorySyncState().tautulli.cursor, new Date(resumed * 1000).toISOString());

    // An older re-read never moves the date back, and another Tautulli user's play that
    // reuses the ID is not taken as this one.
    await importWith([play(firstPlay)], true);
    await importWith([play(resumed + 3600, 8)], true);
    assert.equal(db.countWatchEvents(), 1);
    assert.deepEqual(latestWatch(), [new Date(resumed * 1000).toISOString()]);
  } finally {
    cleanup();
  }
});

test("a full history read moves a stored Tautulli event to a resumed play's date and refreshes progress", async () => {
  const { db, services, cleanup } = createHarness();
  db.saveTautulliSettings({ enabled: true, baseUrl: "http://tautulli:8181", apiKey: "secret" });
  const [viewer] = db.upsertUsers([{ plexUserId: "viewer", plexAccountId: "1", tautulliUserId: "7", username: "viewer", displayName: "Viewer", avatarUrl: null }]);
  db.updateUser(viewer!.id, { enabled: true });
  const series: SonarrSeries = { id: 971, title: "Resumed Show", tvdbId: 9710, seasons: [] };
  const rolling = db.upsertRollingShow(series);
  const play = (date: number) => ({ reference_id: "55", user_id: 7, username: "viewer", user: "Viewer", grandparent_title: "Resumed Show", parent_media_index: 1, media_index: 4, date, rating_key: "episode", grandparent_rating_key: "971" });
  const readInFull = async (history: unknown[]) => {
    const restoreFetch = installFetchStub({ series: [series], tautulliHistory: history, tautulliMetadata: { guids: ["tvdb://9710"] } });
    try { await services.reconcileFullHistory(); } finally { restoreFetch(); }
  };
  try {
    await readInFull([play(1750000000)]);
    await readInFull([play(1784220000)]);
    assert.equal(db.countWatchEvents(), 1);
    assert.deepEqual(db.listProgressForShow(rolling.id).map((item) => item.lastWatchedAt), [new Date(1784220000 * 1000).toISOString()]);
  } finally {
    cleanup();
  }
});

test("a dry-run history import expands an unexpanded season only once", async () => {
  const { db, services, cleanup } = createHarness();
  db.savePlexSettings({ serverUrl: "http://plex:32400", machineIdentifier: "plex-id", token: "tok" });
  const [user] = db.upsertUsers([{ plexUserId: "plex-dry-run", plexAccountId: "1", tautulliUserId: null, username: "dryrunuser", displayName: "Dry Run User", avatarUrl: null }]);
  db.updateUser(user!.id, { enabled: true });

  const series: SonarrSeries = {
    id: 951,
    title: "Dry Run History Test",
    tvdbId: 9510,
    monitored: true,
    monitorNewItems: "none",
    seasons: [{ seasonNumber: 2, monitored: false }],
  };
  const episodes: SonarrEpisode[] = [
    { id: 9511, seriesId: 951, seasonNumber: 2, episodeNumber: 1, monitored: false, hasFile: true, episodeFileId: 95101 },
    { id: 9512, seriesId: 951, seasonNumber: 2, episodeNumber: 2, monitored: false, hasFile: true, episodeFileId: 95102 },
  ];
  db.upsertRollingShow(series);

  const watchedAt = Math.floor(Date.now() / 1000);
  const restoreFetch = installFetchStub({
    series: [series],
    seriesById: { 951: series },
    episodesBySeries: { 951: episodes },
    episodeFilesBySeries: { 951: [] },
    plexHistoryXml: `<?xml version="1.0"?><MediaContainer size="1"><Video type="episode" grandparentTitle="Dry Run History Test" parentIndex="2" index="2" viewedAt="${watchedAt}" historyKey="dry-run-history" grandparentRatingKey="dry-run-show" accountID="1" user="dryrunuser"/></MediaContainer>`,
    plexMetadataXml: '<?xml version="1.0"?><MediaContainer><Directory><Guid id="tvdb://9510" /></Directory></MediaContainer>',
  });
  try {
    const result = await services.importHistory();

    assert.equal(result.changed, 1);
    assert.deepEqual(db.getRollingShowBySeriesId(951)?.expandedSeasons, []);
    assert.equal(db.listHistory(20).filter((entry) => entry.action === "dry_run.sonarr.expand_season").length, 1);
  } finally {
    restoreFetch();
    cleanup();
  }
});

test("a full history reconciliation repairs a previously orphaned Tautulli event and refreshes rolling progress", async () => {
  const { db, services, cleanup } = createHarness();
  db.savePlexSettings({ serverUrl: "http://plex:32400", machineIdentifier: "plex-id", token: "tok" });
  db.updateAppSettings({ dryRun: false });
  db.saveTautulliSettings({ enabled: true, baseUrl: "http://tautulli:8181", apiKey: "secret" });
  const [dave] = db.upsertUsers([{ plexUserId: "plex-dave", plexAccountId: "4", tautulliUserId: null, username: "dave_plex", displayName: "Dave", avatarUrl: null }]);
  db.updateUser(dave!.id, { enabled: true });

  const series: SonarrSeries = { id: 960, title: "Repair Test", monitored: true, monitorNewItems: "none", seasons: [{ seasonNumber: 1, monitored: true }] };
  db.upsertRollingShow(series);

  // Simulates a row imported before #75's fix: Tautulli's friendly name at the time didn't
  // resolve to any Pacearr user, so it landed with user_id = NULL.
  const stored = db.insertWatchEvent({
    source: "tautulli", sourceConnection: "tautulli-install", sourceEventId: "ref-orphan-1", userId: null, plexAccountId: null, username: "Big Chief Dave",
    sonarrSeriesId: 960, showTitle: "Repair Test", seasonNumber: 1, episodeNumber: 2,
    watchedAt: "2026-04-01T10:00:00.000Z", rawPayload: {},
  });
  assert.equal(stored.inserted, true);

  const oldUnix = Math.floor(new Date("2026-04-01T10:00:00.000Z").getTime() / 1000);
  const restoreFetch = installFetchStub({
    series: [series],
    seriesById: { 960: series },
    episodesBySeries: { 960: [] },
    episodeFilesBySeries: { 960: [] },
    tautulliHistory: [{
      reference_id: "ref-orphan-1", user_id: 4, username: "dave_plex", user: "Big Chief Dave",
      grandparent_title: "Repair Test", parent_media_index: 1, media_index: 2, date: oldUnix,
      rating_key: "rk-1", grandparent_rating_key: "grk-1",
    }],
  });
  try {
    // A full reconciliation re-fetches this same event from Tautulli. It's still a
    // duplicate by (source, source_event_id), so it must be repaired in place rather than
    // relying on a fresh insert.
    const result = await services.reconcileFullHistory();

    assert.equal(result.ok, true);
    assert.deepEqual(db.listLatestWatchProgressForUser(dave!.id), [{ sonarrSeriesId: 960, seasonNumber: 1, episodeNumber: 2, watchedAt: "2026-04-01T10:00:00.000Z" }]);
    // Rolling progress must also be refreshed, not just the raw watch_events row.
    const progress = db.listProgressForShow(db.getRollingShowBySeriesId(960)!.id);
    assert.deepEqual(progress.map((item) => ({ userId: item.userId, season: item.lastWatchedSeason, episode: item.lastWatchedEpisode })), [{ userId: dave!.id, season: 1, episode: 2 }]);
  } finally {
    restoreFetch();
    cleanup();
  }
});

test("a full history reconciliation refreshes rolling progress after repairing an orphaned Plex series link", async () => {
  const { db, services, cleanup } = createHarness();
  db.savePlexSettings({ serverUrl: "http://plex:32400", machineIdentifier: "plex-id", token: "tok" });
  db.updateAppSettings({ dryRun: false });
  const [viewer] = db.upsertUsers([{ plexUserId: "plex-viewer", plexAccountId: "1", tautulliUserId: null, username: "viewer", displayName: "Viewer", avatarUrl: null }]);
  db.updateUser(viewer!.id, { enabled: true });
  const series: SonarrSeries = { id: 962, title: "Plex Repair Test", tvdbId: 9620, monitored: true, monitorNewItems: "none", seasons: [{ seasonNumber: 2, monitored: true }] };
  const rolling = db.upsertRollingShow(series);
  db.insertWatchEvent({
    source: "plex-history", sourceConnection: "plex-id", sourceEventId: "plex-orphan-1", userId: viewer!.id, plexAccountId: "1", username: "viewer",
    sonarrSeriesId: null, showTitle: "Plex Repair Test", seasonNumber: 2, episodeNumber: 3,
    watchedAt: "2026-04-02T10:00:00.000Z", rawPayload: {},
  });
  const viewedAt = Math.floor(new Date("2026-04-02T10:00:00.000Z").getTime() / 1000);
  const restoreFetch = installFetchStub({
    series: [series],
    plexHistoryXml: `<?xml version="1.0"?><MediaContainer size="1"><Video type="episode" historyKey="plex-orphan-1" grandparentTitle="Plex Repair Test" parentIndex="2" index="3" viewedAt="${viewedAt}" grandparentRatingKey="plex-repair-show" accountID="1" user="viewer"/></MediaContainer>`,
    plexMetadataXml: '<?xml version="1.0"?><MediaContainer><Directory><Guid id="tvdb://9620" /></Directory></MediaContainer>',
  });
  try {
    const result = await services.reconcileFullHistory();

    assert.equal(result.ok, true);
    assert.equal(result.imported, 0);
    assert.equal(result.matched, 0);
    assert.equal(result.changed, 1);
    assert.deepEqual(db.listProgressForShow(rolling.id).map((item) => ({ userId: item.userId, season: item.lastWatchedSeason, episode: item.lastWatchedEpisode })), [
      { userId: viewer!.id, season: 2, episode: 3 },
    ]);
  } finally {
    restoreFetch();
    cleanup();
  }
});

test("manual Tautulli mapping refreshes rolling progress from relinked history", () => {
  const { db, services, cleanup } = createHarness();
  try {
    const [dave] = db.upsertUsers([{ plexUserId: "plex-dave", plexAccountId: "4", tautulliUserId: null, username: "dave", displayName: "Dave", avatarUrl: null }]);
    const rolling = db.upsertRollingShow({ id: 961, title: "Manual Mapping Test" });
    db.insertWatchEvent({
      source: "tautulli", sourceConnection: "tautulli-install", sourceEventId: "manual-map-orphan", userId: null, plexAccountId: null, username: "Different Tautulli Name",
      sonarrSeriesId: 961, showTitle: "Manual Mapping Test", seasonNumber: 2, episodeNumber: 4,
      watchedAt: "2026-04-02T10:00:00.000Z", rawPayload: { user_id: 47 },
    });

    assert.deepEqual(services.mapTautulliUser(dave.id, "47", "Different Tautulli Name"), { linkedEvents: 1 });
    assert.deepEqual(db.listProgressForShow(rolling.id).map((item) => ({ userId: item.userId, season: item.lastWatchedSeason, episode: item.lastWatchedEpisode })), [
      { userId: dave.id, season: 2, episode: 4 },
    ]);
  } finally {
    cleanup();
  }
});

function rollingSeries(id: number): SonarrSeries {
  return {
    id,
    title: "Delay Test",
    monitored: true,
    monitorNewItems: "none",
    seasons: [{ seasonNumber: 1, monitored: true }],
  };
}

function rollingEpisodes(id: number): SonarrEpisode[] {
  return [
    { id: id * 10 + 1, seriesId: id, seasonNumber: 1, episodeNumber: 1, monitored: true, hasFile: true, episodeFileId: id * 100 + 1 },
    { id: id * 10 + 2, seriesId: id, seasonNumber: 1, episodeNumber: 2, monitored: true, hasFile: true, episodeFileId: id * 100 + 2 },
  ];
}

test("rolling reconciliation waits for the default seven-day inactivity delay", async () => {
  const { db, services, cleanup } = createHarness();
  const series = rollingSeries(901);
  const requests: Array<{ method: string; pathname: string }> = [];
  const restoreFetch = installFetchStub({ seriesById: { 901: series }, episodesBySeries: { 901: rollingEpisodes(901) }, episodeFilesBySeries: { 901: [] }, requests });
  try {
    db.updateAppSettings({ dryRun: false });
    const rolling = db.upsertRollingShow({ id: 901, title: series.title });
    db.markSeasonExpanded(rolling.id, 1, "2026-01-01T00:00:00.000Z", { reason: "watched" });
    db.markSeasonInactive(rolling.id, 1, new Date(Date.now() - 6 * 24 * 60 * 60 * 1000).toISOString());

    await services.reconcileRollingShows();

    assert.deepEqual(db.getRollingShow(rolling.id)?.expandedSeasons, [1]);
    assert.equal(requests.some((request) => request.method === "DELETE"), false);
  } finally {
    restoreFetch();
    cleanup();
  }
});

test("rolling reconciliation honours a custom delay and immediate cleanup at zero", async () => {
  const { db, services, cleanup } = createHarness();
  const series = rollingSeries(902);
  const requests: Array<{ method: string; pathname: string }> = [];
  const restoreFetch = installFetchStub({ seriesById: { 902: series }, episodesBySeries: { 902: rollingEpisodes(902) }, episodeFilesBySeries: { 902: [] }, requests });
  try {
    db.updateAppSettings({ dryRun: false, progressiveCleanupDelayDays: 3 });
    const rolling = db.upsertRollingShow({ id: 902, title: series.title });
    db.markSeasonExpanded(rolling.id, 1, "2026-01-01T00:00:00.000Z", { reason: "watched" });
    db.markSeasonInactive(rolling.id, 1, new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString());
    await services.reconcileRollingShows();
    assert.deepEqual(db.getRollingShow(rolling.id)?.expandedSeasons, [1]);

    db.updateAppSettings({ progressiveCleanupDelayDays: 0 });
    await services.reconcileRollingShows();
    assert.deepEqual(db.getRollingShow(rolling.id)?.expandedSeasons, []);
    assert.equal(requests.some((request) => request.method === "DELETE" && request.pathname.endsWith("/90202")), true);
  } finally {
    restoreFetch();
    cleanup();
  }
});

test("progressive cleanup deletes a multipart file shared only by eligible non-pilot seasons once", async () => {
  const { db, services, cleanup } = createHarness();
  const series: SonarrSeries = {
    id: 904,
    title: "Batch Cleanup Test",
    monitored: true,
    monitorNewItems: "none",
    seasons: [1, 2].map((seasonNumber) => ({ seasonNumber, monitored: true })),
  };
  const episodes: SonarrEpisode[] = [
    { id: 90401, seriesId: 904, seasonNumber: 1, episodeNumber: 1, monitored: true, hasFile: true, episodeFileId: 90401 },
    { id: 90402, seriesId: 904, seasonNumber: 1, episodeNumber: 2, monitored: true, hasFile: true, episodeFileId: 90499 },
    { id: 90411, seriesId: 904, seasonNumber: 2, episodeNumber: 1, monitored: true, hasFile: true, episodeFileId: 90411 },
    { id: 90412, seriesId: 904, seasonNumber: 2, episodeNumber: 2, monitored: true, hasFile: true, episodeFileId: 90499 },
  ];
  const requests: Array<{ method: string; pathname: string }> = [];
  const restoreFetch = installFetchStub({ seriesById: { 904: series }, episodesBySeries: { 904: episodes }, episodeFilesBySeries: { 904: [] }, requests });
  try {
    db.updateAppSettings({ dryRun: false, progressiveCleanupDelayDays: 0 });
    const rolling = db.upsertRollingShow({ id: 904, title: series.title });
    db.markSeasonExpanded(rolling.id, 1, "2026-01-01T00:00:00.000Z", { reason: "watched" });
    db.markSeasonExpanded(rolling.id, 2, "2026-01-01T00:00:00.000Z", { reason: "watched" });

    await (services as unknown as { performProgressiveCleanup: (rollingShowId: number, currentSeason: number, observedAt: Date) => Promise<void> })
      .performProgressiveCleanup(rolling.id, 3, new Date("2026-01-02T00:00:00.000Z"));

    assert.deepEqual(
      requests.filter((request) => request.method === "DELETE").map((request) => request.pathname),
      ["/api/v3/episodefile/90499"],
    );
  } finally {
    restoreFetch();
    cleanup();
  }
});

test("a returning active viewer clears an inactive season's cleanup timer", async () => {
  const { db, services, cleanup } = createHarness();
  const series = rollingSeries(903);
  const restoreFetch = installFetchStub({ seriesById: { 903: series }, episodesBySeries: { 903: rollingEpisodes(903) }, episodeFilesBySeries: { 903: [] } });
  try {
    db.updateAppSettings({ dryRun: false, progressiveCleanupDelayDays: 0 });
    const [user] = db.upsertUsers([{ plexUserId: "plex-delay", plexAccountId: "delay", tautulliUserId: null, username: "delay", displayName: "Delay", avatarUrl: null }]);
    db.updateUser(user.id, { enabled: true });
    const rolling = db.upsertRollingShow({ id: 903, title: series.title });
    db.markSeasonExpanded(rolling.id, 1, "2026-01-01T00:00:00.000Z", { reason: "watched" });
    db.markSeasonInactive(rolling.id, 1, "2026-01-01T00:00:00.000Z");
    db.upsertRollingUserProgress(rolling.id, user.id, 1, 2, new Date().toISOString());

    await services.reconcileRollingShows();

    assert.deepEqual(db.getRollingShow(rolling.id)?.expandedSeasons, [1]);
    assert.equal(db.getSeasonInactiveSince(rolling.id, 1), null);
  } finally {
    restoreFetch();
    cleanup();
  }
});

test("full history reconciliation leaves incremental source cursors unchanged", async () => {
  const { db, services, cleanup } = createHarness();
  db.savePlexSettings({ serverUrl: "http://plex:32400", machineIdentifier: "plex-id", token: "tok" });
  db.saveHistorySyncState({
    plex: { backfillComplete: true, cursor: "2026-04-01T10:00:00.000Z" },
    tautulli: { backfillComplete: false, cursor: null },
  });
  const restoreFetch = installFetchStub({ series: [] });
  try {
    const result = await services.reconcileFullHistory();
    assert.equal(result.ok, true);
    assert.equal(result.fetched, 0);
    assert.deepEqual(db.getHistorySyncState(), {
      plex: { backfillComplete: true, cursor: "2026-04-01T10:00:00.000Z" },
      tautulli: { backfillComplete: false, cursor: null },
    });
    assert.equal(db.listHistory(1)[0]?.action, "history.full_reconcile");
  } finally {
    restoreFetch();
    cleanup();
  }
});

test("enrolling a show seeds rolling progress from watch history that was already matched before enrollment", async () => {
  const { db, services, cleanup } = createHarness();
  const [user] = db.upsertUsers([{ plexUserId: "plex-1", plexAccountId: "1", tautulliUserId: null, username: "bob", displayName: "Bob", avatarUrl: null }]);
  db.updateUser(user.id, { enabled: true });

  const fringe: SonarrSeries = { id: 800, title: "Fringe", year: 2008, seasons: [] };
  const restoreFetch = installFetchStub({ seriesById: { 800: fringe } });
  try {
    // Simulate matching having already happened via a routine history-import run,
    // long before the show is enrolled.
    db.insertWatchEvent({
      source: "plex-history", sourceConnection: "plex-id",
      sourceEventId: "pre-matched-1",
      userId: user.id,
      plexAccountId: "1",
      username: "bob",
      sonarrSeriesId: 800,
      showTitle: "Fringe",
      seasonNumber: 2,
      episodeNumber: 4,
      watchedAt: "2026-04-05T10:00:00.000Z",
      rawPayload: {},
    });

    const result = await services.enrollShow(800, { applyBaseline: false, importHistory: false });
    assert.equal(result.ok, true);

    const rolling = db.getRollingShowBySeriesId(800);
    assert.ok(rolling);
    const progress = db.listProgressForShow(rolling!.id);
    assert.equal(progress.length, 1);
    assert.equal(progress[0]?.userId, user.id);
    assert.equal(progress[0]?.lastWatchedSeason, 2);
    assert.equal(progress[0]?.lastWatchedEpisode, 4);
  } finally {
    restoreFetch();
    cleanup();
  }
});

test("manual enrollment applies its pilot baseline before its full history reconciliation", async () => {
  const { db, services, cleanup } = createHarness();
  db.savePlexSettings({ serverUrl: "http://plex:32400", machineIdentifier: "plex-id", token: "tok" });
  db.updateAppSettings({ dryRun: false });
  const [user] = db.upsertUsers([{ plexUserId: "plex-1", plexAccountId: "1", tautulliUserId: null, username: "bob", displayName: "Bob", avatarUrl: null }]);
  db.updateUser(user.id, { enabled: true });
  const series: SonarrSeries = { id: 804, title: "Immediate Baseline", tvdbId: 804, seasons: [{ seasonNumber: 1, monitored: true }, { seasonNumber: 2, monitored: false }] };
  const episodes: SonarrEpisode[] = [
    { id: 8041, seriesId: 804, seasonNumber: 1, episodeNumber: 1, title: "Pilot", monitored: false },
    { id: 8042, seriesId: 804, seasonNumber: 1, episodeNumber: 2, title: "Second", monitored: true, hasFile: true, episodeFileId: 8042 },
    { id: 8043, seriesId: 804, seasonNumber: 2, episodeNumber: 1, title: "Second season pilot", monitored: true },
    { id: 8044, seriesId: 804, seasonNumber: 2, episodeNumber: 2, title: "Second season episode", monitored: true, hasFile: true, episodeFileId: 8044 },
  ];
  const requests: Array<{ method: string; pathname: string; search?: string; body?: string }> = [];
  const viewedAt = Math.floor(Date.now() / 1000);
  const restoreFetch = installFetchStub({
    series: [series], seriesById: { 804: series }, episodesBySeries: { 804: episodes }, requests,
    plexHistoryXml: `<?xml version="1.0"?><MediaContainer size="1"><Video type="episode" historyKey="immediate-baseline-history" grandparentTitle="Immediate Baseline" parentIndex="2" index="2" viewedAt="${viewedAt}" grandparentRatingKey="immediate-baseline" accountID="1" user="bob"/></MediaContainer>`,
    plexMetadataXml: '<?xml version="1.0"?><MediaContainer><Directory><Guid id="tvdb://804" /></Directory></MediaContainer>',
  });
  try {
    const result = await services.enrollShow(804, { applyBaseline: true, importHistory: true });

    assert.equal(result.ok, true);
    const firstSonarrMutation = requests.findIndex((request) => request.pathname.startsWith("/api/v3/") && request.method !== "GET");
    const historyRead = requests.findIndex((request) => request.pathname === "/status/sessions/history/all");
    assert.ok(firstSonarrMutation >= 0);
    assert.ok(historyRead >= 0);
    assert.ok(firstSonarrMutation < historyRead, "the pilot baseline must reach Sonarr before the full history read");
    const fileDeletes = requests.filter((request) => request.method === "DELETE" && request.pathname.startsWith("/api/v3/episodefile/"));
    assert.deepEqual(fileDeletes.map((request) => request.pathname), ["/api/v3/episodefile/8042"]);
    assert.ok(requests.indexOf(fileDeletes[0]!) > historyRead, "the provisional baseline must not delete episode files");
    assert.deepEqual(db.getRollingShowBySeriesId(804)?.expandedSeasons, [2]);
  } finally {
    restoreFetch();
    cleanup();
  }
});

test("an interrupted manual enrollment stays protected when a new service instance starts", async () => {
  const { db, services, dir, cleanup } = createHarness();
  db.updateAppSettings({ dryRun: false, progressiveCleanupDelayDays: 0 });
  const series: SonarrSeries = { id: 805, title: "Interrupted Enrollment", seasons: [{ seasonNumber: 1, monitored: true }] };
  const requests: Array<{ method: string; pathname: string; search?: string; body?: string }> = [];
  const restoreFetch = installFetchStub({
    series: [series], seriesById: { 805: series }, requests,
    episodesBySeries: { 805: [
      { id: 8051, seriesId: 805, seasonNumber: 1, episodeNumber: 1, title: "Pilot", monitored: true },
      { id: 8052, seriesId: 805, seasonNumber: 1, episodeNumber: 2, title: "Second", monitored: true, hasFile: true, episodeFileId: 8052 },
    ] },
  });
  try {
    const enrollment = await services.beginEnrollment(805, { applyBaseline: true, importHistory: true });
    assert.equal(db.isRollingShowAwaitingHistory(enrollment.rolling.id), true);
    const restarted = new PacearrServices(db, silentLogger(), new ImageCacheService(dir, silentLogger()), dir);
    const before = requests.length;
    await restarted.reconcileRollingShows();
    assert.deepEqual(requests.slice(before), [], "the restarted reconciler leaves monitoring and files alone");
  } finally {
    restoreFetch();
    cleanup();
  }
});

test("a full history read does not clear a guard renewed during the read", async () => {
  const { db, services, cleanup } = createHarness();
  try {
    const show = db.upsertRollingShow({ id: 1, title: "Guarded Show" });
    db.markRollingShowAwaitingHistory(show.id);
    const captured = db.listRollingShowsAwaitingHistory();
    services.importHistory = async () => {
      db.markRollingShowAwaitingHistory(show.id);
      return { ok: true, message: "History read completed." };
    };
    await services.reconcileFullHistory();
    const remaining = db.listRollingShowsAwaitingHistory();
    assert.equal(remaining.length, 1);
    assert.equal(remaining[0]?.id, show.id);
    assert.notEqual(remaining[0]?.guard, captured[0]?.guard);
  } finally {
    cleanup();
  }
});

for (const replace of [false, true]) {
  test(`rolling reconciliation skips a show ${replace ? "re-enrolled" : "marked"} while processing an earlier show`, async () => {
    const { db, services, cleanup } = createHarness();
    db.updateAppSettings({ dryRun: false, progressiveCleanupDelayDays: 0 });
    const earlier = { id: 806, title: "A Earlier", seasons: [] };
    const later = { id: 807, title: "Z Later", seasons: [] };
    db.upsertRollingShow(earlier);
    let guarded = db.upsertRollingShow(later);
    const requests: Array<{ method: string; pathname: string; search?: string; body?: string }> = [];
    const restoreFetch = installFetchStub({ series: [earlier, later], seriesById: { 806: earlier, 807: later }, requests });
    const fakeFetch = globalThis.fetch;
    let marked = false;
    globalThis.fetch = async (input, init) => {
      if (!marked) {
        marked = true;
        if (replace) {
          db.deleteRollingShow(guarded.id);
          guarded = db.upsertRollingShow(later);
        }
        db.markRollingShowAwaitingHistory(guarded.id);
      }
      return fakeFetch(input, init);
    };
    try {
      const result = await services.reconcileRollingShows();
      assert.equal(result.ok, true);
      assert.equal(marked, true);
      assert.equal(requests.some(({ pathname, search }) => pathname.endsWith("/807") || search?.includes("seriesId=807")), false);
      assert.equal(db.isRollingShowAwaitingHistory(guarded.id), true);
    } finally {
      restoreFetch();
      cleanup();
    }
  });
}

test("manual enrollment preserves files when full history reconciliation reports errors", async () => {
  const { db, services, cleanup } = createHarness();
  db.updateAppSettings({ dryRun: false });
  const series: SonarrSeries = { id: 805, title: "Degraded History", seasons: [{ seasonNumber: 1, monitored: true }] };
  const episodes: SonarrEpisode[] = [
    { id: 8051, seriesId: 805, seasonNumber: 1, episodeNumber: 1, title: "Pilot", monitored: true, hasFile: true, episodeFileId: 8051 },
    { id: 8052, seriesId: 805, seasonNumber: 1, episodeNumber: 2, title: "Second", monitored: true, hasFile: true, episodeFileId: 8052 },
  ];
  const requests: Array<{ method: string; pathname: string; search?: string; body?: string }> = [];
  const restoreFetch = installFetchStub({ series: [series], seriesById: { 805: series }, episodesBySeries: { 805: episodes }, requests });
  try {
    const result = await services.enrollShow(805, { applyBaseline: true, importHistory: true });

    assert.equal(result.ok, true);
    assert.equal(requests.some((request) => request.method === "DELETE" && request.pathname === "/api/v3/episodefile/8052"), false);
    assert.equal(db.listHistory(10).some((event) => event.action === "history.full_reconcile" && event.level === "warn"), true);
    assert.equal(db.isRollingShowAwaitingHistory(db.getRollingShowBySeriesId(805)!.id), true);
  } finally {
    restoreFetch();
    cleanup();
  }
});

test("enrollment repairs and seeds previously unmatched history with a full verified source read", async () => {
  const { db, services, cleanup } = createHarness();
  db.savePlexSettings({ serverUrl: "http://plex:32400", machineIdentifier: "plex-id", token: "tok" });
  db.updateAppSettings({ dryRun: false });
  const [user] = db.upsertUsers([{ plexUserId: "plex-1", plexAccountId: "1", tautulliUserId: null, username: "bob", displayName: "Bob", avatarUrl: null }]);
  db.updateUser(user.id, { enabled: true });
  const fringe: SonarrSeries = { id: 802, title: "Fringe", tvdbId: 82066, year: 2008, seasons: [] };
  const other: SonarrSeries = { id: 803, title: "Other Show", tvdbId: 82067, seasons: [{ seasonNumber: 2, monitored: false }] };
  const otherRolling = db.upsertRollingShow(other);
  db.upsertRollingUserProgress(otherRolling.id, user.id, 2, 3, new Date().toISOString());
  db.insertWatchEvent({
    source: "plex-history", sourceConnection: "plex-id", sourceEventId: "pre-enrollment-orphan", userId: user.id, plexAccountId: "1", username: "bob",
    sonarrSeriesId: null, showTitle: "Fringe", seasonNumber: 2, episodeNumber: 4,
    watchedAt: "2026-04-05T10:00:00.000Z", rawPayload: {},
  });
  const viewedAt = Math.floor(new Date("2026-04-05T10:00:00.000Z").getTime() / 1000);
  const restoreFetch = installFetchStub({
    series: [fringe, other], seriesById: { 802: fringe, 803: other },
    plexHistoryXml: `<?xml version="1.0"?><MediaContainer size="1"><Video type="episode" historyKey="pre-enrollment-orphan" grandparentTitle="Fringe" parentIndex="2" index="4" viewedAt="${viewedAt}" grandparentRatingKey="fringe-show" accountID="1" user="bob"/></MediaContainer>`,
    plexMetadataXml: '<?xml version="1.0"?><MediaContainer><Directory><Guid id="tvdb://82066" /></Directory></MediaContainer>',
  });
  try {
    const result = await services.enrollShow(802, { applyBaseline: false, importHistory: true });

    assert.equal(result.ok, true);
    assert.equal(result.changed, 2);
    assert.deepEqual(db.listProgressForShow(db.getRollingShowBySeriesId(802)!.id).map((item) => ({ userId: item.userId, season: item.lastWatchedSeason, episode: item.lastWatchedEpisode })), [
      { userId: user.id, season: 2, episode: 4 },
    ]);
    assert.deepEqual(db.getRollingShowBySeriesId(803)?.expandedSeasons, [2]);
  } finally {
    restoreFetch();
    cleanup();
  }
});

test("reset and unenrolment are blocked while asynchronous enrollment setup is pending", async () => {
  const { services, cleanup } = createHarness();
  const fringe: SonarrSeries = { id: 801, title: "Fringe", year: 2008, seasons: [] };
  const restoreFetch = installFetchStub({ seriesById: { 801: fringe } });
  try {
    const enrollment = await services.beginEnrollment(801, { applyBaseline: false, importHistory: false });
    await assert.rejects(() => services.beginEnrollment(801, { applyBaseline: false, importHistory: false }), /already running/);
    const reconciliation = await services.reconcileRollingShows();
    const reset = await services.resetShow(enrollment.rolling.id);
    const remove = await services.removeShow(enrollment.rolling.id);

    assert.equal(reconciliation.ok, true);
    assert.equal(reconciliation.changed, 0);
    assert.equal(reset.ok, false);
    assert.equal(remove.ok, false);
    assert.match(reset.message, /still running/);
    assert.match(remove.message, /still running/);

    await services.completeEnrollment(enrollment.series, enrollment.rolling, enrollment.operation, { applyBaseline: false, importHistory: false });
  } finally {
    restoreFetch();
    cleanup();
  }
});

test("reset clears prefetch targets before applying the pilot baseline", async () => {
  const { db, services, cleanup } = createHarness();
  const series: SonarrSeries = {
    id: 904,
    title: "Prefetch Reset",
    monitored: true,
    monitorNewItems: "none",
    seasons: [{ seasonNumber: 1, monitored: true }],
  };
  const episodes: SonarrEpisode[] = [
    { id: 9041, seriesId: 904, seasonNumber: 1, episodeNumber: 1, monitored: true, hasFile: true, episodeFileId: 90401 },
    { id: 9042, seriesId: 904, seasonNumber: 1, episodeNumber: 2, monitored: true, hasFile: true, episodeFileId: 90402 },
  ];
  const requests: Array<{ method: string; pathname: string; body?: string }> = [];
  const restoreFetch = installFetchStub({
    seriesById: { 904: series },
    episodesBySeries: { 904: episodes },
    episodeFilesBySeries: { 904: [{ id: 90402, seriesId: 904, seasonNumber: 1, size: 100 }] },
    requests,
  });
  try {
    db.updateAppSettings({ dryRun: false });
    const [user] = db.upsertUsers([{ plexUserId: "plex-reset", plexAccountId: "reset", tautulliUserId: null, username: "reset", displayName: "Reset", avatarUrl: null }]);
    const rolling = db.upsertRollingShow({ id: 904, title: series.title });
    db.recordPrefetchedEpisodes(rolling.id, user.id, 1, [2], "2026-08-03T10:00:00.000Z");

    const result = await services.resetShow(rolling.id);

    assert.equal(result.ok, true);
    assert.deepEqual(db.listPrefetchedEpisodes(rolling.id), []);
    assert.equal(requests.some((request) => request.method === "PUT" && request.pathname.endsWith("/episode/monitor") && JSON.parse(request.body ?? "{}").monitored === false && JSON.parse(request.body ?? "{}").episodeIds?.includes(9042)), true);
    assert.equal(requests.some((request) => request.method === "DELETE" && request.pathname.endsWith("/90402")), true);
  } finally {
    restoreFetch();
    cleanup();
  }
});

test("dry-run reset excludes prefetch targets from the projected pilot baseline", async () => {
  const skippedMutations: Array<{ action?: string; episodes?: Array<{ id: number; monitored: boolean }>; episodeFileIds?: number[] }> = [];
  const logger = {
    debug() {},
    info() {},
    warn(_message: string, meta?: unknown) {
      if (meta && typeof meta === "object") skippedMutations.push(meta as typeof skippedMutations[number]);
    },
    error() {},
  } as unknown as Logger;
  const { db, services, cleanup } = createHarness(logger);
  const series: SonarrSeries = {
    id: 907,
    title: "Dry Run Prefetch Reset",
    monitored: true,
    monitorNewItems: "none",
    seasons: [{ seasonNumber: 1, monitored: true }],
  };
  const episodes: SonarrEpisode[] = [
    { id: 9071, seriesId: 907, seasonNumber: 1, episodeNumber: 1, monitored: true, hasFile: true, episodeFileId: 90701 },
    { id: 9072, seriesId: 907, seasonNumber: 1, episodeNumber: 2, monitored: true, hasFile: true, episodeFileId: 90702 },
  ];
  const restoreFetch = installFetchStub({
    seriesById: { 907: series },
    episodesBySeries: { 907: episodes },
    episodeFilesBySeries: { 907: [{ id: 90702, seriesId: 907, seasonNumber: 1, size: 100 }] },
  });
  try {
    const [user] = db.upsertUsers([{ plexUserId: "plex-dry-reset", plexAccountId: "dry-reset", tautulliUserId: null, username: "dry-reset", displayName: "Dry Reset", avatarUrl: null }]);
    const rolling = db.upsertRollingShow({ id: 907, title: series.title });
    db.recordPrefetchedEpisodes(rolling.id, user.id, 1, [2], "2026-08-03T10:00:00.000Z");

    const result = await services.resetShow(rolling.id);

    assert.equal(result.ok, true);
    assert.equal(db.listPrefetchedEpisodes(rolling.id).length, 1);
    assert.equal(skippedMutations.find((mutation) => mutation.action === "update-episodes-monitoring")?.episodes?.some((episode) => episode.id === 9072 && !episode.monitored), true);
    assert.deepEqual(skippedMutations.find((mutation) => mutation.action === "delete-episode-files")?.episodeFileIds, [90702]);
  } finally {
    restoreFetch();
    cleanup();
  }
});

test("dry-run expansion does not clear existing prefetch targets", async () => {
  const { db, services, cleanup } = createHarness();
  try {
    const [user] = db.upsertUsers([{ plexUserId: "plex-dry-expand", plexAccountId: "dry-expand", tautulliUserId: null, username: "dry-expand", displayName: "Dry Expand", avatarUrl: null }]);
    const rolling = db.upsertRollingShow({ id: 908, title: "Dry Run Expansion" });
    db.markSeasonExpanded(rolling.id, 1, "2026-08-03T10:00:00.000Z", { reason: "watched" });
    db.recordPrefetchedEpisodes(rolling.id, user.id, 1, [2], "2026-08-03T10:00:00.000Z");
    db.updateAppSettings({ dryRun: true });

    const result = await services.expandSeason(908, 1, "2026-08-03T11:00:00.000Z", "test", { reason: "watched" });

    assert.equal(result, false);
    assert.equal(db.listPrefetchedEpisodes(rolling.id).length, 1);
  } finally {
    cleanup();
  }
});

test("scheduled reconciliation clears prefetch records when active progress retains their season", async () => {
  const { db, services, cleanup } = createHarness();
  const series: SonarrSeries = {
    id: 909,
    title: "Reconciled Prefetch",
    monitored: true,
    monitorNewItems: "none",
    seasons: [{ seasonNumber: 2, monitored: false }],
  };
  const episodes: SonarrEpisode[] = [
    { id: 9091, seriesId: 909, seasonNumber: 2, episodeNumber: 1, monitored: true, hasFile: true },
    { id: 9092, seriesId: 909, seasonNumber: 2, episodeNumber: 2, monitored: true, hasFile: true },
    { id: 9093, seriesId: 909, seasonNumber: 2, episodeNumber: 3, monitored: true, hasFile: true },
  ];
  const restoreFetch = installFetchStub({ seriesById: { 909: series }, episodesBySeries: { 909: episodes } });
  try {
    db.updateAppSettings({ dryRun: false });
    const [user] = db.upsertUsers([{ plexUserId: "plex-reconciled", plexAccountId: "reconciled", tautulliUserId: null, username: "reconciled", displayName: "Reconciled", avatarUrl: null }]);
    db.updateUser(user.id, { enabled: true });
    const rolling = db.upsertRollingShow({ id: 909, title: series.title });
    db.recordPrefetchedEpisodes(rolling.id, user.id, 2, [2, 3], "2026-08-03T10:00:00.000Z");
    db.upsertRollingUserProgress(rolling.id, user.id, 2, 3, new Date().toISOString());

    const result = await services.reconcileRollingShows();

    assert.equal(result.ok, true);
    assert.deepEqual(db.getRollingShow(rolling.id)?.expandedSeasons, [2]);
    assert.deepEqual(db.listPrefetchedEpisodes(rolling.id), []);
    // The season is promoted through the same expansion a live watch would use.
    assert.equal(db.listHistory(10).some((entry) => {
      if (entry.action !== "sonarr.expand_season") return false;
      const details = JSON.parse(entry.details);
      return details.source === "active-progress-reconcile" && details.seasonNumber === 2;
    }), true);
  } finally {
    restoreFetch();
    cleanup();
  }
});

test("scheduled reconciliation reclaims stale prefetches that no active viewer needs", async () => {
  const { db, services, cleanup } = createHarness();
  const series: SonarrSeries = {
    id: 905,
    title: "Stale Prefetch",
    monitored: true,
    monitorNewItems: "none",
    seasons: [{ seasonNumber: 1, monitored: true }],
  };
  const episodes: SonarrEpisode[] = [
    { id: 9051, seriesId: 905, seasonNumber: 1, episodeNumber: 1, monitored: true, hasFile: true, episodeFileId: 90501 },
    { id: 9052, seriesId: 905, seasonNumber: 1, episodeNumber: 2, monitored: true, hasFile: true, episodeFileId: 90502 },
  ];
  const requests: Array<{ method: string; pathname: string; body?: string }> = [];
  const restoreFetch = installFetchStub({
    seriesById: { 905: series },
    episodesBySeries: { 905: episodes },
    episodeFilesBySeries: { 905: [{ id: 90502, seriesId: 905, seasonNumber: 1, size: 100 }] },
    requests,
  });
  try {
    db.updateAppSettings({ dryRun: false, progressiveCleanupDelayDays: 3 });
    const [user] = db.upsertUsers([{ plexUserId: "plex-stale", plexAccountId: "stale", tautulliUserId: null, username: "stale", displayName: "Stale", avatarUrl: null }]);
    const rolling = db.upsertRollingShow({ id: 905, title: series.title });
    db.recordPrefetchedEpisodes(rolling.id, user.id, 1, [2], "2026-01-01T10:00:00.000Z");

    const result = await services.reconcileRollingShows();

    assert.equal(result.ok, true);
    assert.deepEqual(db.listPrefetchedEpisodes(rolling.id), []);
    assert.equal(requests.some((request) => request.method === "PUT" && request.pathname.endsWith("/episode/monitor") && JSON.parse(request.body ?? "{}").monitored === false && JSON.parse(request.body ?? "{}").episodeIds?.includes(9052)), true);
    assert.equal(requests.some((request) => request.method === "DELETE" && request.pathname.endsWith("/90502")), true);
  } finally {
    restoreFetch();
    cleanup();
  }
});

test("scheduled reconciliation leaves stale prefetches alone when progressive cleanup is disabled", async () => {
  const { db, services, cleanup } = createHarness();
  const series: SonarrSeries = {
    id: 906,
    title: "Cleanup Disabled",
    monitored: true,
    monitorNewItems: "none",
    seasons: [{ seasonNumber: 1, monitored: true }],
  };
  const episodes: SonarrEpisode[] = [
    { id: 9061, seriesId: 906, seasonNumber: 1, episodeNumber: 1, monitored: true, hasFile: true, episodeFileId: 90601 },
    { id: 9062, seriesId: 906, seasonNumber: 1, episodeNumber: 2, monitored: true, hasFile: true, episodeFileId: 90602 },
  ];
  const requests: Array<{ method: string; pathname: string; body?: string }> = [];
  const restoreFetch = installFetchStub({
    seriesById: { 906: series },
    episodesBySeries: { 906: episodes },
    episodeFilesBySeries: { 906: [{ id: 90602, seriesId: 906, seasonNumber: 1, size: 100 }] },
    requests,
  });
  try {
    db.updateAppSettings({ dryRun: false, progressiveCleanupEnabled: false, progressiveCleanupDelayDays: 0 });
    const [user] = db.upsertUsers([{ plexUserId: "plex-disabled", plexAccountId: "disabled", tautulliUserId: null, username: "disabled", displayName: "Disabled", avatarUrl: null }]);
    const rolling = db.upsertRollingShow({ id: 906, title: series.title });
    db.recordPrefetchedEpisodes(rolling.id, user.id, 1, [2], "2026-01-01T10:00:00.000Z");

    const result = await services.reconcileRollingShows();

    assert.equal(result.ok, true);
    assert.equal(db.listPrefetchedEpisodes(rolling.id).length, 1);
    assert.equal(requests.some((request) => request.method === "PUT" && request.pathname.endsWith("/episode/monitor") && JSON.parse(request.body ?? "{}").monitored === false && JSON.parse(request.body ?? "{}").episodeIds?.includes(9062)), false);
    assert.equal(requests.some((request) => request.method === "DELETE" && request.pathname.endsWith("/90602")), false);
  } finally {
    restoreFetch();
    cleanup();
  }
});

test("listRecommendations computes precise per-season savings, excludes enrolled/fully-retained shows, and sorts by savings descending", async () => {
  const { db, services, cleanup } = createHarness();

  // Candidate A: no viewers, both seasons drop to pilot-only. Bigger savings.
  const showA: SonarrSeries = {
    id: 500,
    title: "Warehouse 13",
    year: 2009,
    seasons: [
      { seasonNumber: 1, monitored: true, statistics: { episodeCount: 2, totalEpisodeCount: 2, sizeOnDisk: 2_000_000_000 } },
      { seasonNumber: 2, monitored: true, statistics: { episodeCount: 2, totalEpisodeCount: 2, sizeOnDisk: 3_000_000_000 } },
    ],
    statistics: { sizeOnDisk: 5_000_000_000 },
  };
  const episodesA: SonarrEpisode[] = [
    { id: 101, seriesId: 500, seasonNumber: 1, episodeNumber: 1, monitored: true, hasFile: true, episodeFileId: 9001 },
    { id: 102, seriesId: 500, seasonNumber: 1, episodeNumber: 2, monitored: true, hasFile: true, episodeFileId: 9002 },
    { id: 201, seriesId: 500, seasonNumber: 2, episodeNumber: 1, monitored: true, hasFile: true, episodeFileId: 9003 },
    { id: 202, seriesId: 500, seasonNumber: 2, episodeNumber: 2, monitored: true, hasFile: true, episodeFileId: 9004 },
  ];
  const episodeFilesA: SonarrEpisodeFile[] = [
    { id: 9001, seriesId: 500, seasonNumber: 1, size: 900_000_000 },
    { id: 9002, seriesId: 500, seasonNumber: 1, size: 1_100_000_000 },
    { id: 9003, seriesId: 500, seasonNumber: 2, size: 1_400_000_000 },
    { id: 9004, seriesId: 500, seasonNumber: 2, size: 1_600_000_000 },
  ];

  // Candidate B: an enabled user actively watching season 2, so season 1 drops
  // but season 2 is retained. Smaller savings than A.
  db.upsertUsers([{ plexUserId: "plex-2", plexAccountId: "2", tautulliUserId: null, username: "carol", displayName: "Carol", avatarUrl: null }]);
  const user = db.listUsers().find((candidate) => candidate.username === "carol")!;
  db.updateUser(user.id, { enabled: true });
  const showB: SonarrSeries = {
    id: 600,
    title: "Continuum",
    year: 2012,
    seasons: [
      { seasonNumber: 1, monitored: true, statistics: { episodeCount: 1, totalEpisodeCount: 1, sizeOnDisk: 500_000_000 } },
      { seasonNumber: 2, monitored: true, statistics: { episodeCount: 1, totalEpisodeCount: 1, sizeOnDisk: 500_000_000 } },
    ],
    statistics: { sizeOnDisk: 1_000_000_000 },
  };
  const episodesB: SonarrEpisode[] = [
    { id: 301, seriesId: 600, seasonNumber: 1, episodeNumber: 1, monitored: true, hasFile: true, episodeFileId: 9101 },
    { id: 401, seriesId: 600, seasonNumber: 2, episodeNumber: 1, monitored: true, hasFile: true, episodeFileId: 9102 },
  ];
  const episodeFilesB: SonarrEpisodeFile[] = [
    { id: 9101, seriesId: 600, seasonNumber: 1, size: 400_000_000 },
    { id: 9102, seriesId: 600, seasonNumber: 2, size: 400_000_000 },
  ];
  db.insertWatchEvent({
    source: "plex-history", sourceConnection: "plex-id", sourceEventId: "continuum-1", userId: user.id, plexAccountId: "2", username: "carol",
    sonarrSeriesId: 600, showTitle: "Continuum", seasonNumber: 2, episodeNumber: 1,
    watchedAt: new Date().toISOString(), rawPayload: {},
  });

  // Candidate C: fully retained already (single season, actively watched) — should be excluded entirely.
  db.upsertUsers([{ plexUserId: "plex-3", plexAccountId: "3", tautulliUserId: null, username: "dave", displayName: "Dave", avatarUrl: null }]);
  const user2 = db.listUsers().find((candidate) => candidate.username === "dave")!;
  db.updateUser(user2.id, { enabled: true });
  const showC: SonarrSeries = {
    id: 650,
    title: "Firefly",
    year: 2002,
    seasons: [{ seasonNumber: 1, monitored: true, statistics: { episodeCount: 1, totalEpisodeCount: 1, sizeOnDisk: 300_000_000 } }],
    statistics: { sizeOnDisk: 300_000_000 },
  };
  const episodesC: SonarrEpisode[] = [
    { id: 501, seriesId: 650, seasonNumber: 1, episodeNumber: 1, monitored: true, hasFile: true, episodeFileId: 9201 },
  ];
  db.insertWatchEvent({
    source: "plex-history", sourceConnection: "plex-id", sourceEventId: "firefly-1", userId: user2.id, plexAccountId: "3", username: "dave",
    sonarrSeriesId: 650, showTitle: "Firefly", seasonNumber: 1, episodeNumber: 1,
    watchedAt: new Date().toISOString(), rawPayload: {},
  });

  // Candidate D: already enrolled — must be excluded regardless of its data.
  const showD: SonarrSeries = {
    id: 700,
    title: "Enrolled Show",
    year: 2015,
    seasons: [{ seasonNumber: 1, monitored: true, statistics: { episodeCount: 1, totalEpisodeCount: 1, sizeOnDisk: 10_000_000_000 } }],
    statistics: { sizeOnDisk: 10_000_000_000 },
  };
  db.upsertRollingShow(showD);

  const restoreFetch = installFetchStub({
    series: [showA, showB, showC, showD],
    episodesBySeries: { 500: episodesA, 600: episodesB, 650: episodesC },
    episodeFilesBySeries: { 500: episodeFilesA, 600: episodeFilesB },
  });
  db.saveSonarrLibraryCache([showA, showB, showC, showD].map((series) => ({ series, posterUrl: null })));

  try {
    await services.refreshRecommendations();
    const result = services.listRecommendations();
    assert.ok(result.generatedAt);

    assert.deepEqual(result.candidates.map((candidate) => candidate.sonarrSeriesId), [500, 600]);

    const [candidateA, candidateB] = result.candidates;
    assert.deepEqual(candidateA!.retainedSeasons, []);
    assert.deepEqual(candidateA!.droppedSeasons, [1, 2]);
    assert.equal(candidateA!.projectedSavingsBytes, 1_100_000_000 + 1_600_000_000);
    assert.equal(candidateA!.viewerCount, 0);

    assert.deepEqual(candidateB!.retainedSeasons, [2]);
    assert.deepEqual(candidateB!.droppedSeasons, [1]);
    assert.equal(candidateB!.projectedSavingsBytes, 100_000_000);
    assert.equal(candidateB!.viewerCount, 1);
    assert.equal(candidateA!.ignored, false);
    assert.equal(result.ignoredCount, 0);

    assert.ok(!result.candidates.some((candidate) => candidate.sonarrSeriesId === 650), "fully-retained show should be excluded");
    assert.ok(!result.candidates.some((candidate) => candidate.sonarrSeriesId === 700), "already-enrolled show should be excluded");

    db.updateAppSettings({ recommendationMinimumSavingsGb: 1 });
    const cutoffResult = services.listRecommendations();
    assert.deepEqual(cutoffResult.candidates.map((candidate) => candidate.sonarrSeriesId), [500]);
  } finally {
    restoreFetch();
    cleanup();
  }
});

test("recommendation refresh does not fetch Sonarr when the library cache is empty", async () => {
  const warnings: string[] = [];
  const logger = {
    debug() {}, info() {}, error() {},
    warn(message: string) { warnings.push(message); },
  } as unknown as Logger;
  const { db, services, cleanup } = createHarness(logger);
  try {
    await services.refreshRecommendations();

    assert.equal(db.getRecommendationCache(), null);
    assert.deepEqual(warnings, ["Skipped recommendation refresh; Sonarr library cache is empty"]);
  } finally {
    cleanup();
  }
});

test("recommendation refresh skips a Sonarr failure and logs it without losing other candidates", async () => {
  const warnings: Array<{ message: string; meta?: unknown }> = [];
  const logger = {
    debug() {},
    info() {},
    warn(message: string, meta?: unknown) { warnings.push({ message, meta }); },
    error() {},
  } as unknown as Logger;
  const { db, services, cleanup } = createHarness(logger);
  const broken: SonarrSeries = {
    id: 1000,
    title: "Broken Episode File Reference",
    seasons: [{ seasonNumber: 1, monitored: true, statistics: { episodeCount: 2, totalEpisodeCount: 2, sizeOnDisk: 2_000 } }],
  };
  const healthy: SonarrSeries = {
    id: 1001,
    title: "Healthy Recommendation",
    seasons: [{ seasonNumber: 1, monitored: true, statistics: { episodeCount: 2, totalEpisodeCount: 2, sizeOnDisk: 2_000 } }],
  };
  const episodes = (seriesId: number): SonarrEpisode[] => [
    { id: seriesId + 1, seriesId, seasonNumber: 1, episodeNumber: 1, monitored: true, hasFile: true, episodeFileId: seriesId + 10 },
    { id: seriesId + 2, seriesId, seasonNumber: 1, episodeNumber: 2, monitored: true, hasFile: true, episodeFileId: seriesId + 20 },
  ];
  const restoreFetch = installFetchStub({
    series: [broken, healthy],
    episodesBySeries: { 1000: episodes(1000), 1001: episodes(1001) },
    episodeFilesBySeries: { 1001: [
      { id: 1011, seriesId: 1001, seasonNumber: 1, size: 500 },
      { id: 1021, seriesId: 1001, seasonNumber: 1, size: 1_500 },
    ] },
    episodeFileErrorsBySeries: { 1000: "EpisodeFile with ID 258557 does not exist" },
  });
  db.saveSonarrLibraryCache([broken, healthy].map((series) => ({ series, posterUrl: null })));

  try {
    await services.refreshRecommendations();
    assert.deepEqual(services.listRecommendations().candidates.map((candidate) => candidate.sonarrSeriesId), [1001]);
    const skipped = warnings.find((warning) => warning.message === "Skipped show during recommendation refresh");
    assert.ok(skipped);
    assert.equal((skipped.meta as { seriesId: number }).seriesId, 1000);
    assert.equal((skipped.meta as { title: string }).title, "Broken Episode File Reference");
    assert.equal((skipped.meta as { error: string }).error, "Sonarr returned HTTP 404.");
  } finally {
    restoreFetch();
    cleanup();
  }
});

test("recommendation refresh keeps the previous cache when every candidate fails", async () => {
  const errors: Array<{ message: string; meta?: unknown }> = [];
  const logger = {
    debug() {},
    info() {},
    warn() {},
    error(message: string, meta?: unknown) { errors.push({ message, meta }); },
  } as unknown as Logger;
  const { db, services, cleanup } = createHarness(logger);
  const show: SonarrSeries = {
    id: 1100,
    title: "Unavailable Recommendation",
    seasons: [{ seasonNumber: 1, monitored: true, statistics: { episodeCount: 2, totalEpisodeCount: 2, sizeOnDisk: 2_000 } }],
  };
  const restoreFetch = installFetchStub({
    series: [show],
    episodesBySeries: { 1100: [
      { id: 1101, seriesId: 1100, seasonNumber: 1, episodeNumber: 1, monitored: true, hasFile: true, episodeFileId: 1110 },
      { id: 1102, seriesId: 1100, seasonNumber: 1, episodeNumber: 2, monitored: true, hasFile: true, episodeFileId: 1120 },
    ] },
    episodeFileErrorsBySeries: { 1100: "EpisodeFile with ID 999999 does not exist" },
  });
  db.saveSonarrLibraryCache([{ series: show, posterUrl: null }]);

  try {
    db.saveRecommendationCache([{
      sonarrSeriesId: 9999,
      title: "Previous Recommendation",
      year: null,
      posterUrl: null,
      status: null,
      seasonCount: 1,
      episodeCount: 2,
      sizeOnDiskBytes: 2_000,
      retainedSeasons: [],
      droppedSeasons: [1],
      viewerCount: 0,
      viewers: [],
      projectedSavingsBytes: 1_000,
      ignored: false,
    }]);

    await services.refreshRecommendations();

    assert.deepEqual(services.listRecommendations().candidates.map((candidate) => candidate.sonarrSeriesId), [9999]);
    assert.equal(errors[0]?.message, "Recommendation refresh failed for every candidate; keeping previous cache");
    assert.deepEqual(errors[0]?.meta, { attempted: 1, skipped: 1 });
  } finally {
    restoreFetch();
    cleanup();
  }
});

test("ignored recommendations are persistent, hidden by default, and can be restored", async () => {
  const { db, services, cleanup } = createHarness();
  const show: SonarrSeries = {
    id: 900,
    title: "Never Watching",
    seasons: [{ seasonNumber: 1, monitored: true, statistics: { episodeCount: 2, totalEpisodeCount: 2, sizeOnDisk: 1_000 } }],
  };
  const restoreFetch = installFetchStub({
    series: [show],
    episodesBySeries: {
      900: [
        { id: 1, seriesId: 900, seasonNumber: 1, episodeNumber: 1, monitored: true, hasFile: true, episodeFileId: 1 },
        { id: 2, seriesId: 900, seasonNumber: 1, episodeNumber: 2, monitored: true, hasFile: true, episodeFileId: 2 },
      ],
    },
    episodeFilesBySeries: { 900: [{ id: 1, seriesId: 900, seasonNumber: 1, size: 400 }] },
  });
  db.saveSonarrLibraryCache([{ series: show, posterUrl: null }]);

  try {
    await services.refreshRecommendations();
    await services.ignoreRecommendation(900, show.title);
    const hidden = services.listRecommendations();
    assert.deepEqual(hidden.candidates, []);
    assert.equal(hidden.ignoredCount, 1);

    const included = services.listRecommendations(true);
    assert.equal(included.candidates[0]?.ignored, true);

    await services.unignoreRecommendation(900);
    const restored = services.listRecommendations();
    assert.equal(restored.candidates[0]?.ignored, false);
    assert.equal(restored.ignoredCount, 0);
  } finally {
    restoreFetch();
    cleanup();
  }
});

test("Sonarr library refresh persists shows for synchronous cached listing", async () => {
  const { services, cleanup } = createHarness();
  const show: SonarrSeries = {
    id: 901,
    title: "Cached Show",
    year: 2020,
    seasons: [{ seasonNumber: 1, monitored: true, statistics: { episodeCount: 8, totalEpisodeCount: 8, sizeOnDisk: 1_000 } }],
  };
  const restoreFetch = installFetchStub({ series: [show] });
  try {
    await services.refreshSonarrLibrary();
    restoreFetch();

    const cached = services.listShows();
    assert.equal(cached.length, 1);
    assert.equal(cached[0]?.title, "Cached Show");
    assert.equal(cached[0]?.seasonCount, 1);
    assert.equal(cached[0]?.episodeCount, 8);
  } finally {
    // restoreFetch is idempotent enough for cleanup if the assertion above fails
    restoreFetch();
    cleanup();
  }
});

test("history import reads a changed or unknown Tautulli server in full instead of resuming from another server's cursor", async () => {
  // Watched well before the stored cursor, so an incremental read skips it.
  const olderWatch = { reference_id: "new-server-older-watch", user_id: 7, username: "viewer", user: "Viewer", grandparent_title: "Gold Rush: Alaska", parent_media_index: 16, media_index: 23, date: 1784220000, rating_key: "episode", grandparent_rating_key: "118306" };
  const cursor = new Date().toISOString();
  const importedFrom = async (connection: string | undefined) => {
    const { db, services, cleanup } = createHarness();
    db.saveTautulliSettings({ enabled: true, baseUrl: "http://tautulli:8181", apiKey: "secret" });
    db.saveHistorySyncState({
      plex: { backfillComplete: false, cursor: null },
      tautulli: { backfillComplete: true, cursor, ...(connection === undefined ? {} : { connection }) },
    });
    const restoreFetch = installFetchStub({ tautulliHistory: [olderWatch], tautulliMetadata: { guids: [] } });
    try {
      await services.importHistory();
      return { imported: db.listUnmatchedWatchEvents().length, syncedConnection: db.getHistorySyncState().tautulli.connection };
    } finally {
      restoreFetch();
      cleanup();
    }
  };

  assert.deepEqual(await importedFrom("http://tautulli-old:8181"), { imported: 1, syncedConnection: "tautulli-install" });
  assert.deepEqual(await importedFrom("other-install"), { imported: 1, syncedConnection: "tautulli-install" }, "another install is read in full");
  assert.deepEqual(await importedFrom("tautulli-install"), { imported: 0, syncedConnection: "tautulli-install" }, "the same install resumes from its cursor");
  // A cursor stamped with the configured URL (migration 23, or before the install ID was
  // known) may come from an install since replaced behind that URL, so it is read in full.
  assert.deepEqual(await importedFrom("http://tautulli:8181"), { imported: 1, syncedConnection: "tautulli-install" }, "a URL-stamped cursor is read in full");
  // Migration 23 stamps cursors saved before connections were recorded, so one still
  // unstamped is treated as belonging to another server.
  assert.deepEqual(await importedFrom(undefined), { imported: 1, syncedConnection: "tautulli-install" }, "an unstamped cursor is read in full");
});

test("history import keeps a new Plex server's events that reuse an old server's history keys", async () => {
  const { db, services, cleanup } = createHarness();
  const historyXml = (episode: number) => `<?xml version="1.0"?><MediaContainer size="1"><Video type="episode" grandparentTitle="Gold Rush: Alaska" parentIndex="16" index="${episode}" viewedAt="1784220000" historyKey="/status/sessions/history/1" ratingKey="episode" grandparentRatingKey="118306" accountID="1" user="viewer"/></MediaContainer>`;
  const importFrom = async (machineIdentifier: string, episode: number) => {
    db.savePlexSettings({ serverUrl: "http://plex:32400", machineIdentifier, token: "tok" });
    services.invalidateSourceIdentityScope("plex");
    const restoreFetch = installFetchStub({ plexHistoryXml: historyXml(episode) });
    try { await services.importHistory(); } finally { restoreFetch(); }
  };
  try {
    // Until its machine identifier is known, the server is identified by URL. Learning
    // the identifier must not import the same history a second time.
    await importFrom("", 23);
    await importFrom("plex-one", 23);
    assert.equal(db.countWatchEvents(), 1);
    // A different server at the same address numbers its history from 1 as well.
    await importFrom("plex-two", 24);
    assert.equal(db.countWatchEvents(), 2);
    assert.deepEqual(db.listUnmatchedWatchEvents().map((event) => event.episodeNumber).sort(), [23, 24]);
  } finally {
    cleanup();
  }
});

test("history import identifies Tautulli by its install ID, across URL changes and upgrades", async () => {
  const { db, services, cleanup } = createHarness();
  const watch = (referenceId: string, episode: number) => ({ reference_id: referenceId, user_id: 7, username: "viewer", user: "Viewer", grandparent_title: "Gold Rush: Alaska", parent_media_index: 16, media_index: episode, date: 1784220000, rating_key: "episode", grandparent_rating_key: "118306" });
  const importFrom = async (baseUrl: string, tautulliInstallId: string | null, history: unknown[]) => {
    db.saveTautulliSettings({ enabled: true, baseUrl, apiKey: "secret" });
    services.invalidateSourceIdentityScope("tautulli");
    const restoreFetch = installFetchStub({ tautulliHistory: history, tautulliInstallId, tautulliMetadata: { guids: [] } });
    try { await services.importHistory(); } finally { restoreFetch(); }
  };
  try {
    // Stamped with the URL, as migration 27 stamps rows imported before this change.
    await importFrom("http://tautulli:8181", null, [watch("1", 1)]);
    await importFrom("http://tautulli:8181", "install-a", [watch("1", 1)]);
    assert.equal(db.countWatchEvents(), 1, "reading the same Tautulli under its install ID imports no duplicates");
    assert.equal(db.getHistorySyncState().tautulli.connection, "install-a");

    await importFrom("https://tautulli.example", "install-a", [watch("1", 1)]);
    assert.equal(db.countWatchEvents(), 1, "a new URL for the same install imports no duplicates");

    await importFrom("http://tautulli-new:8181", "install-b", [watch("1", 2), watch("2", 3)]);
    assert.equal(db.countWatchEvents(), 3, "a new install's events are kept even when they reuse reference IDs");
    assert.equal(db.getHistorySyncState().tautulli.connection, "install-b");

    // Reinstalled behind the same URL and API key while Pacearr keeps running, with no
    // settings save: the install ID is asked for on every run, not cached.
    const restoreFetch = installFetchStub({ tautulliHistory: [watch("1", 4)], tautulliInstallId: "install-c", tautulliMetadata: { guids: [] } });
    try { await services.importHistory(); } finally { restoreFetch(); }
    assert.equal(db.countWatchEvents(), 4, "a reinstalled Tautulli's events are kept without a settings change");
    assert.equal(db.getHistorySyncState().tautulli.connection, "install-c");
  } finally {
    cleanup();
  }
});

test("history import does not attribute a replaced Tautulli's history to the install now at its URL", async () => {
  const { db, services, cleanup } = createHarness();
  const watch = (date: number, episode: number) => ({ reference_id: "1", user_id: 7, username: "viewer", user: "Viewer", grandparent_title: "Gold Rush: Alaska", parent_media_index: 16, media_index: episode, date, rating_key: "episode", grandparent_rating_key: "118306" });
  const importFrom = async (tautulliInstallId: string | null, history: unknown[]) => {
    const restoreFetch = installFetchStub({ tautulliHistory: history, tautulliInstallId, tautulliMetadata: { guids: [] } });
    try { await services.importHistory(); } finally { restoreFetch(); }
  };
  try {
    db.saveTautulliSettings({ enabled: true, baseUrl: "http://tautulli:8181", apiKey: "secret" });
    // The old install's watch, stored under the URL as migration 27 stamps it.
    await importFrom(null, [watch(1784220000, 1)]);
    // A fresh install replaced it behind the same URL before the upgrade, and numbers its
    // history from 1 again. Its watch is kept; the old row is not moved to its install ID.
    await importFrom("install-new", [watch(1784300000, 9)]);
    assert.equal(db.countWatchEvents(), 2);
    assert.deepEqual(db.listUnmatchedWatchEvents().map((event) => event.episodeNumber).sort((a, b) => a - b), [1, 9]);
  } finally {
    cleanup();
  }
});

test("discovering Plex users links history imported before they were known and refreshes their progress", async () => {
  const { db, services, cleanup } = createHarness();
  db.savePlexSettings({ serverUrl: "http://plex:32400", machineIdentifier: "plex-id", token: "tok" });
  db.savePlexOwner({ plexId: "9001", username: "owner", displayName: "Owner", email: null, avatarUrl: null, plexToken: "tok" });
  const rolling = db.upsertRollingShow({ id: 700, title: "The Wire", year: 2002, seasons: [] });
  // Imported while neither viewer existed: the friend by Plex.tv account ID, the owner
  // by the server-local ID "1" that Plex's history endpoint reports.
  const orphan = (sourceEventId: string, plexAccountId: string, seasonNumber: number, episodeNumber: number) => db.insertWatchEvent({
    source: "plex-history", sourceConnection: "plex-id", sourceEventId, userId: null, plexAccountId, username: null, sonarrSeriesId: 700,
    showTitle: "The Wire", seasonNumber, episodeNumber, watchedAt: new Date().toISOString(), rawPayload: {},
  });
  orphan("friend-watch", "4242", 2, 3);
  orphan("owner-watch", "1", 1, 5);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    if (url.hostname === "plex.tv" && url.pathname === "/api/users") {
      return new Response('<MediaContainer><User id="4242" username="friend" title="Friend" /></MediaContainer>', { status: 200, headers: { "content-type": "application/xml" } });
    }
    throw new Error(`Unhandled fetch in test: ${url.toString()}`);
  }) as typeof fetch;
  try {
    await services.discoverPlexUsers();

    const users = db.listUsers();
    const friend = users.find((user) => user.plexAccountId === "4242")!;
    const owner = users.find((user) => user.plexUserId === "9001")!;
    const progress = db.listProgressForShow(rolling.id).map((row) => [row.userId, row.lastWatchedSeason, row.lastWatchedEpisode]);
    assert.deepEqual(progress.sort(), [[friend.id, 2, 3], [owner.id, 1, 5]].sort());
  } finally {
    globalThis.fetch = originalFetch;
    cleanup();
  }
});

test("discovering Plex users leaves history unlinked when its account ID belongs to more than one user", async () => {
  const { db, services, cleanup } = createHarness();
  db.savePlexSettings({ serverUrl: "http://plex:32400", machineIdentifier: "plex-id", token: "tok" });
  db.savePlexOwner({ plexId: "9001", username: "owner", displayName: "Owner", email: null, avatarUrl: null, plexToken: "tok" });
  // An older stored user sharing the friend's account ID, alongside the one about to be discovered.
  db.upsertUsers([{ plexUserId: "legacy-4242", plexAccountId: "4242", tautulliUserId: null, username: "legacy", displayName: "Legacy", avatarUrl: null }]);
  db.upsertRollingShow({ id: 700, title: "The Wire", year: 2002, seasons: [] });
  const orphan = (sourceEventId: string, plexAccountId: string) => db.insertWatchEvent({
    source: "plex-history", sourceConnection: "plex-id", sourceEventId, userId: null, plexAccountId, username: null, sonarrSeriesId: 700,
    showTitle: "The Wire", seasonNumber: 1, episodeNumber: 2, watchedAt: new Date().toISOString(), rawPayload: {},
  });
  // "1" is both the owner's server-local ID and, here, a friend's Plex.tv account ID.
  orphan("server-local-one", "1");
  orphan("shared-account", "4242");
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    if (url.hostname === "plex.tv" && url.pathname === "/api/users") {
      return new Response('<MediaContainer><User id="1" username="one" title="One" /><User id="4242" username="friend" title="Friend" /></MediaContainer>', { status: 200, headers: { "content-type": "application/xml" } });
    }
    throw new Error(`Unhandled fetch in test: ${url.toString()}`);
  }) as typeof fetch;
  try {
    await services.discoverPlexUsers();

    // Neither event is attributed to anyone, so no viewer's progress moves.
    for (const user of db.listUsers()) assert.deepEqual(db.listLatestWatchProgressForUser(user.id), [], `${user.username} has no linked history`);
    assert.equal(db.listUsers().length, 4);
  } finally {
    globalThis.fetch = originalFetch;
    cleanup();
  }
});

test("Enrolled lists every enrolled show, including one the Sonarr library cache has not seen yet", () => {
  // Regression for #196: an automatic enrolment between six-hourly library refreshes
  // was recorded but missing from Enrolled until someone pressed Refresh.
  const { db, services, cleanup } = createHarness();
  const cached: SonarrSeries = {
    id: 1,
    title: "Cached Show",
    year: 2001,
    seasons: [{ seasonNumber: 1, monitored: true, statistics: { episodeCount: 3, sizeOnDisk: 5_000 } }],
    statistics: { sizeOnDisk: 5_000 },
  };
  try {
    db.saveSonarrLibraryCache([{ series: cached, posterUrl: "/images/cached.jpg" }]);
    db.upsertRollingShow(cached);
    db.upsertRollingShow({ id: 2, title: "The Graham Norton Show", year: 2007 });

    const enrolled = services.listShows({ enrolledOnly: true });
    assert.deepEqual(enrolled.map((show) => [show.sonarrSeriesId, show.enrolled]), [[1, true], [2, true]]);
    // A cached show keeps its Sonarr enrichment; the uncached one uses Pacearr's record.
    assert.equal(enrolled[0]?.posterUrl, "/images/cached.jpg");
    assert.equal(enrolled[0]?.sizeOnDiskBytes, 5_000);
    assert.equal(enrolled[0]?.sonarrDetailsUnavailable, undefined);
    assert.equal(enrolled[1]?.year, 2007);
    assert.equal(enrolled[1]?.posterUrl, null);
    // Its zeroed Sonarr fields are flagged, so the client shows them as unknown.
    assert.equal(enrolled[1]?.sonarrDetailsUnavailable, true);
    assert.deepEqual(services.listShows({ enrolledOnly: true, query: "grah" }).map((show) => show.sonarrSeriesId), [2]);
    // The Sonarr tab remains a view of the library cache.
    assert.deepEqual(services.listShows().map((show) => show.sonarrSeriesId), [1]);
  } finally {
    cleanup();
  }
});

test("Ignored lists every ignore record, whatever the recommendation cache holds", async () => {
  const { db, services, cleanup } = createHarness();
  const candidate = {
    sonarrSeriesId: 10, title: "Small Savings", year: 2010, posterUrl: null, status: "ended", seasonCount: 2, episodeCount: 20,
    sizeOnDiskBytes: 500, retainedSeasons: [1], droppedSeasons: [2], viewerCount: 0, viewers: [], projectedSavingsBytes: 400, ignored: false,
  };
  try {
    db.updateAppSettings({ recommendationMinimumSavingsGb: 1 });
    db.saveRecommendationCache([candidate]);
    await services.ignoreRecommendation(10, "Small Savings");
    await services.ignoreRecommendation(11, "Not In Any Cache");

    const result = services.listRecommendations(true);
    const byId = new Map(result.candidates.map((item) => [item.sonarrSeriesId, item]));
    assert.equal(result.ignoredCount, 2);
    assert.deepEqual([...byId.keys()].sort(), [10, 11]);
    // Below the savings threshold, the cached candidate still supplies its details.
    assert.equal(byId.get(10)?.projectedSavingsBytes, 400);
    assert.equal(byId.get(10)?.ignored, true);
    assert.equal(byId.get(10)?.savingsUnavailable, undefined);
    // With no cached data, the stored title keeps the record visible and restorable.
    assert.equal(byId.get(11)?.title, "Not In Any Cache");
    assert.equal(byId.get(11)?.ignored, true);
    assert.equal(byId.get(11)?.savingsUnavailable, true);
    assert.equal(byId.get(11)?.sonarrDetailsUnavailable, true);

    await services.unignoreRecommendation(11);
    const restored = services.listRecommendations(true);
    assert.deepEqual(restored.candidates.map((item) => item.sonarrSeriesId), [10]);
    assert.equal(restored.ignoredCount, 1);
  } finally {
    cleanup();
  }
});

test("Enrolling a show clears its ignore, and an enrolled show cannot be ignored", async () => {
  const { db, services, cleanup } = createHarness();
  const candidate = {
    sonarrSeriesId: 20, title: "Now Enrolled", year: null, posterUrl: null, status: null, seasonCount: 2, episodeCount: 4,
    sizeOnDiskBytes: 100, retainedSeasons: [1], droppedSeasons: [2], viewerCount: 0, viewers: [], projectedSavingsBytes: 50, ignored: false,
  };
  try {
    // A recommendation calculated before the enrolment must not keep listing the show.
    db.saveRecommendationCache([candidate]);
    assert.equal(await services.ignoreRecommendation(20, "Now Enrolled"), true);
    db.upsertRollingShow({ id: 20, title: "Now Enrolled" });

    assert.deepEqual(db.listIgnoredRecommendationIds(), []);
    assert.equal(await services.ignoreRecommendation(20, "Now Enrolled"), false);
    assert.deepEqual(db.listIgnoredRecommendationIds(), []);
    const result = services.listRecommendations(true);
    assert.deepEqual(result.candidates, []);
    assert.equal(result.ignoredCount, 0);
  } finally {
    cleanup();
  }
});

/**
 * Sonarr answers its series list with `listed` and each by-ID lookup with the status in
 * `byIdStatus` (200 when absent); Plex answers poster uploads with `plexPosterStatus`.
 */
function installDeletedSeriesFetchStub(listed: SonarrSeries[], byIdStatus: Record<number, number>, plexPosterStatus = 200) {
  const originalFetch = globalThis.fetch;
  const posterUploads: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    if (url.hostname === "plex" && url.pathname.endsWith("/posters")) {
      posterUploads.push(url.pathname);
      return new Response("", { status: plexPosterStatus });
    }
    if (url.pathname === "/api/v3/series") return jsonResponse(listed);
    const byId = url.pathname.match(/^\/api\/v3\/series\/(\d+)$/);
    if (byId) {
      const id = Number(byId[1]);
      const status = byIdStatus[id] ?? 200;
      return status === 200 ? jsonResponse({ id, title: `Series ${id}` }) : new Response("{}", { status });
    }
    throw new Error(`Unhandled fetch in test: ${url.toString()}`);
  }) as typeof fetch;
  return { posterUploads, restore: () => { globalThis.fetch = originalFetch; } };
}

test("A library refresh removes Pacearr records only for series Sonarr confirms deleted", async () => {
  const { db, services, cleanup } = createHarness();
  db.updateAppSettings({ dryRun: false });
  // 2 and 5 are deleted (404); 3 is missing only from a stale list read; 4 and 6 fail to look up.
  const stub = installDeletedSeriesFetchStub([{ id: 1, title: "Still Listed" }], { 2: 404, 4: 500, 5: 404, 6: 500 });
  try {
    for (const id of [1, 2, 3, 4]) db.upsertRollingShow({ id, title: `Series ${id}` });
    await services.ignoreRecommendation(5, "Series 5");
    await services.ignoreRecommendation(6, "Series 6");

    await services.refreshSonarrLibrary();

    assert.deepEqual(db.listRollingShows().map((show) => show.sonarrSeriesId).sort(), [1, 3, 4]);
    assert.deepEqual(db.listIgnoredRecommendationIds(), [6]);
    assert.deepEqual(db.listHistory(10).filter((entry) => entry.action === "show.removed_from_sonarr").map((entry) => entry.title).sort(), ["Series 2", "Series 5"]);
  } finally {
    stub.restore();
    cleanup();
  }
});

for (const phase of ["series list", "deletion lookup"] as const) {
  for (const field of ["baseUrl", "apiKey"] as const) {
    test(`a Sonarr ${field} change during the ${phase} preserves deleted-series candidates`, async () => {
      const { db, services, cleanup } = createHarness();
      db.updateAppSettings({ dryRun: false });
      db.upsertRollingShow({ id: 2, title: "Enrolled" });
      db.ignoreRecommendation(3, "Ignored");
      db.queueSonarrTagRemoval(4, "ignored");
      const stub = installDeletedSeriesFetchStub([{ id: 1, title: "Listed" }], { 2: 404, 3: 404, 4: 404 });
      const fakeFetch = globalThis.fetch;
      let changed = false;
      const lookups: string[] = [];
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input));
        if (changed && url.pathname === "/api/v3/series") {
          return jsonResponse([1, 2, 3, 4].map((id) => ({ id, title: `New instance series ${id}` })));
        }
        if (/^\/api\/v3\/series\/\d+$/.test(url.pathname)) lookups.push(url.pathname);
        const response = await fakeFetch(input, init);
        if (!changed && url.pathname === (phase === "series list" ? "/api/v3/series" : "/api/v3/series/2")) {
          db.saveSonarrSettings({ ...db.getSonarrSettings()!, [field]: field === "baseUrl" ? "http://new-sonarr:8989" : "new-key" });
          changed = true;
        }
        return response;
      }) as typeof fetch;
      try {
        await services.refreshSonarrLibrary();
        assert.equal(changed, true);
        if (phase === "series list") assert.equal(db.getSonarrLibraryCache(), null, "the stale snapshot is not published");
        assert.deepEqual(lookups, phase === "series list" ? [] : ["/api/v3/series/2"], "no further deletion lookups after a connection change");
        await services.refreshSonarrLibrary();
        assert.deepEqual(db.getSonarrLibraryCache()?.items.map((item) => item.series.id), [1, 2, 3, 4]);
        assert.deepEqual(db.listRollingShows().map((show) => show.sonarrSeriesId), [2]);
        assert.deepEqual(db.listIgnoredRecommendationIds(), [3]);
        assert.deepEqual(db.listSonarrTagRemovals(), [{ sonarrSeriesId: 4, tag: "ignored" }]);
        assert.ok(!db.listHistory(10).some((entry) => entry.action === "show.removed_from_sonarr"));
      } finally {
        stub.restore();
        cleanup();
      }
    });
  }
}

test("a Sonarr connection change during Plex restoration keeps the enrolment and artwork backup", async () => {
  const { db, services, cleanup } = createHarness();
  const backupDir = mkdtempSync(path.join(os.tmpdir(), "pacearr-connection-artwork-test-"));
  const originalPosterPath = path.join(backupDir, "original.jpg");
  writeFileSync(originalPosterPath, "original poster");
  db.updateAppSettings({ dryRun: false });
  db.savePlexSettings({ serverUrl: "http://plex:32400", machineIdentifier: "plex-id", token: "tok" });
  const rolling = db.upsertRollingShow({ id: 2, title: "Enrolled" });
  db.ignoreRecommendation(3, "Ignored");
  db.queueSonarrTagRemoval(2, "ignored");
  const artwork = db.createPlexArtwork({
    rollingShowId: rolling.id, plexShowRatingKey: "100", plexItemRatingKey: "101",
    itemType: "season", seasonNumber: 1, originalPosterPath,
    overlayPosterPath: path.join(backupDir, "overlay.jpg"), overlaySha256: "abc123",
  });
  db.setPlexArtworkOverlayApplied(artwork.id, true);
  const stub = installDeletedSeriesFetchStub([{ id: 1, title: "Listed" }], { 2: 404, 3: 404 });
  const fakeFetch = globalThis.fetch;
  let changed = false;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const response = await fakeFetch(input, init);
    if (url.hostname === "plex" && url.pathname.endsWith("/posters")) {
      db.saveSonarrSettings({ ...db.getSonarrSettings()!, baseUrl: "http://new-sonarr:8989" });
      changed = true;
    }
    return response;
  }) as typeof fetch;
  try {
    await services.refreshSonarrLibrary();
    assert.equal(changed, true);
    assert.deepEqual(stub.posterUploads, ["/library/metadata/101/posters"]);
    assert.deepEqual(db.listRollingShows().map((show) => show.sonarrSeriesId), [2]);
    assert.deepEqual(db.listIgnoredRecommendationIds(), [3]);
    assert.deepEqual(db.listSonarrTagRemovals(), [{ sonarrSeriesId: 2, tag: "ignored" }]);
    assert.equal(db.listPlexArtwork(rolling.id).length, 1);
    assert.equal(existsSync(originalPosterPath), true);
    assert.ok(!db.listHistory(10).some((entry) => entry.action === "show.removed_from_sonarr"));

    // A later refresh can acquire the same show again and finish confirmed cleanup.
    globalThis.fetch = fakeFetch;
    await services.refreshSonarrLibrary();
    assert.equal(db.getRollingShow(rolling.id), null);
    assert.equal(existsSync(originalPosterPath), false);
  } finally {
    stub.restore();
    rmSync(backupDir, { recursive: true, force: true });
    cleanup();
  }
});

test("An empty Sonarr series list or dry run never removes Pacearr records", async () => {
  const { db, services, cleanup } = createHarness();
  const stub = installDeletedSeriesFetchStub([], { 2: 404 });
  try {
    db.upsertRollingShow({ id: 2, title: "Series 2" });
    db.updateAppSettings({ dryRun: false });
    // An empty list could be a misconfigured or freshly reset Sonarr, not a deletion.
    await services.refreshSonarrLibrary();
    assert.deepEqual(db.listRollingShows().map((show) => show.sonarrSeriesId), [2]);
    stub.restore();

    // Dry run changes nothing, Pacearr's own records included; it previews each removal.
    const dryRunStub = installDeletedSeriesFetchStub([{ id: 1, title: "Still Listed" }], { 2: 404, 5: 404 });
    await services.ignoreRecommendation(5, "Series 5");
    db.updateAppSettings({ dryRun: true });
    try {
      await services.refreshSonarrLibrary();
      assert.deepEqual(db.listRollingShows().map((show) => show.sonarrSeriesId), [2]);
      assert.deepEqual(db.listIgnoredRecommendationIds(), [5]);
      const history = db.listHistory(10);
      assert.equal(history.some((entry) => entry.action === "show.removed_from_sonarr"), false);
      assert.deepEqual(history.filter((entry) => entry.action === "dry_run.show.removed_from_sonarr").map((entry) => entry.title).sort(), ["Series 2", "Series 5"]);
    } finally {
      dryRunStub.restore();
    }
  } finally {
    stub.restore();
    cleanup();
  }
});

test("A deleted series keeps its enrolment and artwork backup until Plex artwork is restored or gone", async () => {
  const { db, services, cleanup } = createHarness();
  const backupDir = mkdtempSync(path.join(os.tmpdir(), "pacearr-artwork-test-"));
  const originalPosterPath = path.join(backupDir, "original.jpg");
  writeFileSync(originalPosterPath, "original poster");
  db.updateAppSettings({ dryRun: false });
  db.savePlexSettings({ serverUrl: "http://plex:32400", machineIdentifier: "plex-id", token: "tok" });
  const rolling = db.upsertRollingShow({ id: 2, title: "Series 2" });
  const artwork = db.createPlexArtwork({
    rollingShowId: rolling.id,
    plexShowRatingKey: "100",
    plexItemRatingKey: "101",
    itemType: "season",
    seasonNumber: 1,
    originalPosterPath,
    overlayPosterPath: path.join(backupDir, "overlay.jpg"),
    overlaySha256: "abc123",
  });
  db.setPlexArtworkOverlayApplied(artwork.id, true);
  try {
    // An unreachable Plex must not cost the only copy of the original poster.
    const failing = installDeletedSeriesFetchStub([{ id: 1, title: "Still Listed" }], { 2: 404 }, 500);
    try {
      await services.refreshSonarrLibrary();
    } finally {
      failing.restore();
    }
    assert.deepEqual(db.listRollingShows().map((show) => show.sonarrSeriesId), [2]);
    assert.equal(existsSync(originalPosterPath), true);

    // Plex no longer having the item leaves nothing to restore.
    const gone = installDeletedSeriesFetchStub([{ id: 1, title: "Still Listed" }], { 2: 404 }, 404);
    try {
      await services.refreshSonarrLibrary();
      assert.deepEqual(gone.posterUploads, ["/library/metadata/101/posters"]);
    } finally {
      gone.restore();
    }
    assert.deepEqual(db.listRollingShows(), []);
    assert.equal(existsSync(originalPosterPath), false);
  } finally {
    rmSync(backupDir, { recursive: true, force: true });
    cleanup();
  }
});

test("unreadable Tautulli credentials leave its history and cleanup guard intact while Plex imports", async () => {
  const { db, services, dir, cleanup } = createHarness();
  const raw = new Database(path.join(dir, "pacearr.db"));
  const plexXml = '<MediaContainer><Video type="episode" historyKey="41" grandparentTitle="Fixture" parentIndex="1" index="1" viewedAt="1700000000" /></MediaContainer>';
  const requests: Array<{ method: string; pathname: string; search?: string }> = [];
  const restoreFetch = installFetchStub({ plexHistoryXml: plexXml, requests });
  try {
    db.savePlexSettings({ serverUrl: "https://plex.example", machineIdentifier: "server", token: "fixture-plex" });
    const existing = db.insertWatchEvent({
      source: "tautulli", sourceConnection: "old-tautulli", sourceEventId: "old-event",
      userId: null, plexAccountId: null, username: null, sonarrSeriesId: null, showTitle: "Old Tautulli show",
      seasonNumber: 1, episodeNumber: 1, watchedAt: "2024-01-01T00:00:00.000Z", rawPayload: {},
    });
    assert.ok(existing.inserted);
    const syncState = db.getHistorySyncState();
    syncState.tautulli = { cursor: "2024-01-01T00:00:00.000Z", backfillComplete: true, connection: "old-tautulli" };
    db.saveHistorySyncState(syncState);
    const setTautulli = (enabled: boolean, baseUrl: string) => {
      db.saveTautulliSettings({ enabled, baseUrl });
      raw.prepare("UPDATE settings SET value = json_set(value, '$.apiKey', 'paenc:v1:damaged') WHERE key = 'tautulli'").run();
    };

    setTautulli(false, "https://tautulli.example");
    assert.equal((await services.importHistory()).ok, true);
    setTautulli(true, "");
    assert.equal((await services.importHistory()).ok, true);
    assert.equal((await services.checkTautulliActiveSessions()).ok, true);

    setTautulli(true, "https://tautulli.example");
    const result = await services.importHistory();
    assert.equal(result.ok, false);
    assert.match(result.errors?.join(" ") ?? "", /could not be decrypted/);
    assert.equal(result.fetched, 1, "Plex still completes");
    assert.equal(db.getLatestWatchEventAt("tautulli", "old-tautulli"), "2024-01-01T00:00:00.000Z");
    assert.deepEqual(db.getHistorySyncState().tautulli, syncState.tautulli);
    assert.ok(requests.every((request) => request.pathname !== "/api/v2"));

    const show = db.upsertRollingShow({ id: 55, title: "Protected", seasons: [] });
    db.markRollingShowAwaitingHistory(show.id);
    const guards = db.listRollingShowsAwaitingHistory();
    assert.equal((await services.reconcileFullHistory()).ok, false);
    assert.deepEqual(db.listRollingShowsAwaitingHistory(), guards);
  } finally {
    restoreFetch();
    raw.close();
    cleanup();
  }
});
