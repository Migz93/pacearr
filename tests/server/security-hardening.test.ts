import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import test from "node:test";
import { createApp } from "../../src/server/app.js";
import { hashSessionId, isValidSignature, signedValue } from "../../src/server/auth.js";
import type { RuntimeConfig } from "../../src/server/config.js";
import { PacearrDatabase } from "../../src/server/db/index.js";
import { runMigrations } from "../../src/server/db/migrations.js";
import { buildIntegrationUrl } from "../../src/server/integrations/request.js";
import { PlexIntegration } from "../../src/server/integrations/plex.js";
import { SonarrIntegration } from "../../src/server/integrations/sonarr.js";
import { TautulliIntegration } from "../../src/server/integrations/tautulli.js";
import type { Logger } from "../../src/server/logger.js";

function silentLogger() {
  return { debug() {}, info() {}, warn() {}, error() {} } as unknown as Logger;
}

test("session IDs are hashed before persistence and cannot be used as stored", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "pacearr-security-test-"));
  const config: RuntimeConfig = { port: 9302, dataDir: dir, sessionCookieName: "pacearr_test", sessionTtlMs: 1_000, logLevel: "error" };
  const db = new PacearrDatabase(config);
  const sessionId = "bearer-session-token";
  try {
    db.createSession(sessionId, "plex-owner", new Date(Date.now() + 60_000).toISOString());
    const raw = new Database(path.join(dir, "pacearr.db"));
    const stored = raw.prepare("SELECT id FROM sessions").get() as { id: string };
    raw.close();
    assert.equal(stored.id, hashSessionId(sessionId));
    assert.notEqual(stored.id, sessionId);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("session signature validation rejects a same-character-length non-ASCII value without throwing", () => {
  assert.doesNotThrow(() => isValidSignature("secret", "session-id", "é".repeat(64)));
  assert.equal(isValidSignature("secret", "session-id", "é".repeat(64)), false);
});

test("migration 14 hashes an existing session while preserving its usable cookie token", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "pacearr-security-migration-test-"));
  const config: RuntimeConfig = { port: 9302, dataDir: dir, sessionCookieName: "pacearr_test", sessionTtlMs: 1_000, logLevel: "error" };
  const sessionId = "existing-plaintext-session";
  try {
    const raw = new Database(path.join(dir, "pacearr.db"));
    runMigrations(raw, undefined, 13);
    const stamp = new Date().toISOString();
    raw.prepare("INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)").run("plexOwner", JSON.stringify({ plexId: "plex-owner", username: "owner", displayName: "Owner", email: null, avatarUrl: null, plexToken: "token" }), stamp);
    raw.prepare("INSERT INTO sessions (id, plex_id, expires_at, created_at) VALUES (?, ?, ?, ?)").run(sessionId, "plex-owner", new Date(Date.now() + 60_000).toISOString(), stamp);
    raw.close();

    const upgraded = new PacearrDatabase(config);
    const migrated = new Database(path.join(dir, "pacearr.db"));
    const stored = migrated.prepare("SELECT id FROM sessions").get() as { id: string };
    migrated.close();
    assert.equal(stored.id, hashSessionId(sessionId));
    assert.equal(upgraded.getSession(sessionId)?.plexId, "plex-owner");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Plex, Sonarr, and Tautulli reject unsafe URLs and disable redirect following for credentialed requests", async () => {
  const originalFetch = globalThis.fetch;
  const requests: Array<{ url: string; redirect: RequestRedirect | undefined; signal: AbortSignal | null | undefined }> = [];
  globalThis.fetch = (async (input, init) => {
    requests.push({ url: String(input), redirect: init?.redirect, signal: init?.signal });
    const url = new URL(String(input));
    if (url.pathname.includes("identity")) return new Response("<MediaContainer machineIdentifier=\"server\" />", { status: 200 });
    if (url.pathname.includes("system/status")) return new Response(JSON.stringify({ version: "4" }), { status: 200 });
    if (url.pathname === "/api/users") return new Response("<MediaContainer><User id=\"friend\" username=\"friend\" title=\"Friend\" /></MediaContainer>", { status: 200 });
    if (url.pathname === "/users/account.json") return new Response(JSON.stringify({ user: { id: "owner", username: "owner" } }), { status: 200 });
    if (url.pathname === "/api/v2/resources") return new Response(JSON.stringify([{ name: "Plex", clientIdentifier: "server", provides: "server", owned: true, connections: [{ uri: "https://plex.example", local: true }] }]), { status: 200 });
    return new Response(JSON.stringify({ response: { result: "success", data: { tautulli_version: "2" } } }), { status: 200 });
  }) as typeof fetch;
  try {
    const logger = silentLogger();
    assert.deepEqual(await new SonarrIntegration({ baseUrl: "file:///etc", apiKey: "secret" }, logger).testConnection(), { ok: false, message: "Integration URL must be an HTTP(S) URL without credentials, query parameters, or fragments." });
    assert.deepEqual(await new TautulliIntegration({ enabled: true, baseUrl: "https://user:pass@tautulli.example", apiKey: "secret" }, logger).testConnection(), { ok: false, message: "Integration URL must be an HTTP(S) URL without credentials, query parameters, or fragments." });
    assert.deepEqual(await new PlexIntegration({ serverUrl: "file:///etc", machineIdentifier: "", token: "secret" }, logger).testConnection(), { ok: false, message: "Integration URL must be an HTTP(S) URL without credentials, query parameters, or fragments." });

    const plex = new PlexIntegration({ serverUrl: "https://plex.example", machineIdentifier: "", token: "secret" }, logger);
    const plexResult = await plex.testConnection();
    const sonarrResult = await new SonarrIntegration({ baseUrl: "https://sonarr.example", apiKey: "secret" }, logger).testConnection();
    const tautulliResult = await new TautulliIntegration({ enabled: true, baseUrl: "https://tautulli.example", apiKey: "secret" }, logger).testConnection();
    assert.equal(plexResult.ok, true);
    assert.equal(sonarrResult.ok, true);
    assert.equal(tautulliResult.ok, true);
    assert.equal((await plex.getFriendsAndOwner({ plexId: "owner", username: "owner", displayName: "Owner", avatarUrl: null })).length, 2);
    assert.equal((await PlexIntegration.fetchAccountByToken("secret")).plexId, "owner");
    await PlexIntegration.pingToken("secret");
    assert.deepEqual(await PlexIntegration.discoverServers("secret"), [{ name: "Plex", machineIdentifier: "server", connections: [{ uri: "https://plex.example", local: true }] }]);
    assert.ok(requests.length >= 7, `expected at least 7 credentialed requests, saw ${requests.length}`);
    assert.deepEqual(new Set(requests.map((request) => new URL(request.url).host + new URL(request.url).pathname)), new Set([
      "plex.example/identity",
      "sonarr.example/api/v3/system/status",
      "tautulli.example/api/v2",
      "plex.tv/api/users",
      "plex.tv/users/account.json",
      "plex.tv/api/v2/ping",
      "plex.tv/api/v2/resources",
    ]));
    assert.ok(requests.every((request) => request.redirect === "error"));
    assert.ok(requests.every((request) => request.signal instanceof AbortSignal));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("integration request paths cannot replace the configured origin", () => {
  assert.throws(() => buildIntegrationUrl("https://sonarr.example/base", "https://attacker.example/api"), /must be relative/);
  assert.throws(() => buildIntegrationUrl("https://sonarr.example/base", "file:///etc/passwd"), /must be relative/);
  assert.throws(() => buildIntegrationUrl("https://sonarr.example/base", "//attacker.example/api"), /must be relative/);
});

test("credential editors recover without exposing credentials in connection results or logs", async (t) => {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), "pacearr-credential-routes-"));
  const config: RuntimeConfig = { port: 9302, dataDir, sessionCookieName: "pacearr_test", sessionTtlMs: 60_000, logLevel: "info" };
  const { app, db, logger, services } = createApp(config);
  const raw = new Database(path.join(dataDir, "pacearr.db"));
  const ownerToken = "fixture-plex-owner-token";
  const expiredServerToken = "fixture-expired-server-token";
  const sonarrKey = "fixture-sonarr-key";
  const tautulliKey = "fixture-tautulli-key";
  const upstreamAccess = "fixture-upstream-access";
  const upstreamRefresh = "fixture-upstream-refresh";
  const malformed = "paenc:v1:damaged";
  const secretValues = [ownerToken, expiredServerToken, sonarrKey, tautulliKey, upstreamAccess, upstreamRefresh, malformed];
  const owner = { plexId: "owner", username: "owner", displayName: "Owner", email: null, avatarUrl: null, plexToken: ownerToken };
  const savedPlexServer = { serverUrl: "https://plex.example", machineIdentifier: "server-id" };
  db.savePlexOwner(owner);
  db.savePlexSettings({ ...savedPlexServer, token: ownerToken });
  db.saveSonarrSettings({ baseUrl: "https://sonarr.example", apiKey: sonarrKey });
  db.saveTautulliSettings({ enabled: true, baseUrl: "https://tautulli.example", apiKey: tautulliKey });
  const readStoredPlex = raw.prepare("SELECT value FROM settings WHERE key = 'plex'").pluck();
  const damage = raw.prepare("UPDATE settings SET value = json_set(value, ?, ?) WHERE key = ?");
  damage.run("$.plexToken", malformed, "plexOwner");
  damage.run("$.token", malformed, "plex");
  damage.run("$.apiKey", malformed, "sonarr");
  damage.run("$.apiKey", malformed, "tautulli");

  const sessionId = "existing-test-session";
  db.createSession(sessionId, owner.plexId, new Date(Date.now() + 120_000).toISOString());
  const cookie = `${config.sessionCookieName}=${sessionId}.${signedValue(db.getSessionSecret(), sessionId)}`;
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve, reject) => { server.once("listening", resolve); server.once("error", reject); });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;
  const originalFetch = globalThis.fetch;
  let repairServerId = "server-id";
  let rejectLibraryAccess = false;
  let restartMonitorCalls = 0;
  services.restartPlexSessionMonitor = () => { restartMonitorCalls++; };
  let mode: "ok" | "fail" | "malformed" | "command-error" = "ok";
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.origin === base) return originalFetch(input, init);
    const headers = new Headers(init?.headers);
    const secret = headers.get("X-Plex-Token") ?? headers.get("X-Api-Key") ?? url.searchParams.get("X-Plex-Token") ?? url.searchParams.get("apikey");
    if (mode === "fail") return new Response(`Echoed ${secret} ${upstreamRefresh}`, { status: 401, statusText: `Echoed ${secret}` });
    if (mode === "malformed") return new Response(`{"accessToken":"${upstreamAccess}","refreshToken":"${upstreamRefresh}"`);
    if (mode === "command-error") return Response.json({ response: { result: "error", message: upstreamRefresh } });
    switch (url.pathname) {
      case "/users/account.json":
        assert.equal(secret, ownerToken);
        return Response.json({ accessToken: upstreamAccess, refreshToken: upstreamRefresh, user: { id: "owner", username: "owner", title: "Owner", authToken: upstreamAccess } });
      case "/api/v2/resources":
        return Response.json([{
          name: "Test Plex", clientIdentifier: "server-id", provides: "server", owned: true, accessToken: upstreamAccess,
          connections: [{ uri: "https://plex.example", local: true }, { uri: `https://plex.example?token=${upstreamAccess}`, local: false }],
        }]);
      case "/identity":
        assert.equal(secret, ownerToken);
        return new Response(`<MediaContainer machineIdentifier="${repairServerId}" />`);
      case "/library/sections":
        assert.equal(secret, ownerToken);
        return rejectLibraryAccess ? new Response(null, { status: 401 }) : new Response("<MediaContainer />");
      case "/api/users":
        return new Response("<MediaContainer />");
      case "/api/v3/system/status":
        assert.equal(secret, sonarrKey);
        return Response.json({ version: upstreamAccess, apiKey: sonarrKey });
      case "/api/v2":
        assert.equal(secret, tautulliKey);
        return Response.json({ response: { result: "success", data: { tautulli_version: upstreamRefresh, apiKey: tautulliKey } } });
      default:
        throw new Error("Unexpected test request");
    }
  });

  const request = async (pathname: string, body?: object, status = 200) => {
    const response = await fetch(base + pathname, {
      method: body ? "POST" : "GET",
      headers: { cookie, "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const output = await response.text();
    for (const secret of secretValues) assert.equal(output.includes(secret), false, pathname);
    assert.equal(response.status, status, pathname);
    return JSON.parse(output);
  };

  try {
    const settings = await request("/api/settings");
    assert.equal(settings.plex.tokenConfigured, false);
    assert.equal(settings.sonarr.apiKeyConfigured, false);
    assert.equal(settings.tautulli.apiKeyConfigured, false);
    assert.equal((await request("/api/auth/session")).authenticated, true, "damaged owner token does not invalidate the session");
    assert.match((await request("/api/settings/plex/repair", savedPlexServer, 400)).error, /Sign in to Plex again/);
    assert.match((await request("/api/settings/sonarr/test", { baseUrl: "https://sonarr.example" }, 500)).error, /could not be decrypted/);

    assert.match((await request("/api/settings/tautulli", { enabled: false, baseUrl: `https://tautulli.example?apikey=${tautulliKey}` }, 400)).error, /without credentials/);
    await request("/api/settings/tautulli", { enabled: false, baseUrl: "https://tautulli.example" });
    assert.equal(raw.prepare("SELECT json_extract(value, '$.apiKey') FROM settings WHERE key = 'tautulli'").pluck().get(), malformed);
    assert.deepEqual(await request("/api/auth/plex", { authToken: ownerToken }), {
      ok: true, user: { plexId: "owner", username: "owner", displayName: "Owner", email: null, avatarUrl: null },
    });
    const discovery = await request("/api/setup/plex/servers");
    assert.equal(discovery.length, 1);
    assert.equal(discovery[0].uri, "https://plex.example");
    const plex = { mode: "preset", machineIdentifier: "server-id", serverUrl: "https://plex.example" };
    const sonarr = { baseUrl: "https://sonarr.example", apiKey: sonarrKey };
    const tautulli = { enabled: true, baseUrl: "https://tautulli.example", apiKey: tautulliKey };
    assert.deepEqual(await request("/api/settings/plex/test", plex), { ok: true, message: "Connected to Plex." });
    const manual = { mode: "manual", hostname: "plex.example", port: 32400, useSsl: false };
    for (const invalid of [{ hostname: "plex.example/pms" }, { port: 65536 }, { port: 32400.5 }]) {
      assert.match((await request("/api/settings/plex/test", { ...manual, ...invalid }, 400)).error, /whole-number port/);
    }
    assert.equal((await request("/api/settings/plex/test", { ...manual, hostname: "::1" })).ok, true);
    const beforeStaleRepair = readStoredPlex.get();
    assert.match((await request("/api/settings/plex/repair", { ...savedPlexServer, machineIdentifier: "old-server" }, 409)).error, /server has changed/);
    assert.equal(readStoredPlex.get(), beforeStaleRepair);
    assert.equal((await request("/api/settings/plex/repair", savedPlexServer)).plex.tokenConfigured, true);
    assert.equal(db.getPlexSettings()?.token, ownerToken);
    assert.equal(restartMonitorCalls, 1);

    db.savePlexSettings({ serverUrl: "https://plex.example", machineIdentifier: "server-id", token: expiredServerToken });
    assert.equal((await request("/api/settings")).plex.tokenConfigured, true);
    const expiredConnection = readStoredPlex.get();
    rejectLibraryAccess = true;
    assert.equal((await request("/api/settings/plex/repair", savedPlexServer, 400)).error, "Plex returned HTTP 401.");
    assert.equal(readStoredPlex.get(), expiredConnection);
    rejectLibraryAccess = false;
    repairServerId = "different-server";
    assert.match((await request("/api/settings/plex/repair", savedPlexServer, 400)).error, /identity could not be verified/);
    assert.equal(readStoredPlex.get(), expiredConnection);
    assert.equal(restartMonitorCalls, 1);
    repairServerId = "server-id";
    assert.equal((await request("/api/settings/plex/repair", savedPlexServer)).plex.tokenConfigured, true);
    assert.equal(db.getPlexSettings()?.token, ownerToken);
    assert.equal(restartMonitorCalls, 2);

    assert.equal((await request("/api/settings/plex", plex)).plex.tokenConfigured, true);
    assert.equal((await request("/api/settings/sonarr", sonarr)).sonarr.apiKeyConfigured, true);
    assert.equal((await request("/api/settings/tautulli", tautulli)).tautulli.apiKeyConfigured, true);
    assert.deepEqual(await request("/api/settings/sonarr/test", { ...sonarr, apiKey: "" }), { ok: true, message: "Connected to Sonarr." });
    assert.deepEqual(await request("/api/settings/tautulli/test", { ...tautulli, apiKey: "" }), { ok: true, message: "Connected to Tautulli." });

    const disabled = await request("/api/settings/tautulli", { enabled: false, baseUrl: "" });
    assert.equal(disabled.tautulli.apiKeyConfigured, true, "clearing the URL preserves a usable key");
    assert.equal((await request("/api/settings")).tautulli.apiKeyConfigured, true);
    const reenabled = await request("/api/settings/tautulli", { ...tautulli, apiKey: "" });
    assert.equal(reenabled.tautulli.apiKeyConfigured, true);
    assert.equal(db.getTautulliSettings().apiKey, tautulliKey);

    for (const failure of ["fail", "malformed"] as const) {
      mode = failure;
      assert.equal((await request("/api/auth/plex", { authToken: ownerToken }, 500)).ok, undefined);
      assert.equal((await request("/api/settings/plex/test", plex, 400)).ok, false);
      assert.equal((await request("/api/settings/sonarr/test", sonarr)).ok, false);
      assert.equal((await request("/api/settings/sonarr", sonarr, 400)).ok, false);
      assert.equal((await request("/api/settings/tautulli/test", tautulli)).ok, false);
    }

    mode = "command-error";
    assert.equal((await request("/api/settings/tautulli/test", tautulli)).ok, false);

    const invalidRequest = await fetch(base + "/api/auth/plex", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: `{"authToken": ${ownerToken}}`,
    });
    assert.equal(invalidRequest.status, 400);
    assert.deepEqual(await invalidRequest.json(), { error: "Request body must be valid JSON." });

    logger.info("Credential metadata fixture", { apiKey: sonarrKey, credentialKey: tautulliKey, detail: malformed });
    assert.deepEqual(logger.getRecentLogs(1)[0]?.meta, { apiKey: "[REDACTED]", credentialKey: "[REDACTED]", detail: "[REDACTED]" });
    const entries = JSON.stringify(logger.getRecentLogs());
    for (const secret of secretValues) assert.equal(entries.includes(secret), false);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    raw.close();
    await logger.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});
