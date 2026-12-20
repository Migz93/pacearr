import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { signedValue } from "../../src/server/auth.js";
import { PacearrDatabase } from "../../src/server/db/index.js";

async function listen(server: Server): Promise<number> {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return address.port;
}

async function close(server: Server): Promise<void> {
  server.closeAllConnections();
  await new Promise<void>(resolve => server.close(() => resolve()));
}

async function waitFor(check: () => boolean | Promise<boolean>, description: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise<void>(resolve => setTimeout(resolve, 25));
  }
  assert.fail(`Timed out waiting for ${description}`);
}

test("configured Pacearr entrypoint shuts down with a live Plex stream and a discarded history response", async (t) => {
  const dataDir = mkdtempSync(path.join(tmpdir(), "pacearr-configured-shutdown-"));
  let streamConnected = false;
  let streamClosed = false;
  let historyRequested = false;
  let historyClosed = false;
  const upstream = createServer((req, res) => {
    if (req.url?.startsWith("/:/eventsource/notifications")) {
      streamConnected = true;
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write("event: ping\ndata: {}\n\n");
      res.once("close", () => { streamClosed = true; });
    } else if (req.url?.startsWith("/status/sessions/history/all")) {
      historyRequested = true;
      res.writeHead(503, { "content-type": "text/plain" });
      res.write("unavailable");
      // Simulate an error response whose body never finishes.
      res.once("close", () => { historyClosed = true; });
    } else {
      res.writeHead(404);
      res.end();
    }
  });
  t.after(async () => {
    try {
      await close(upstream);
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
  const upstreamPort = await listen(upstream);
  const reservation = createServer();
  const appPort = await listen(reservation);
  await close(reservation);
  const baseUrl = `http://127.0.0.1:${upstreamPort}`;
  const config = { port: appPort, dataDir, sessionCookieName: "pacearr_session", sessionTtlMs: 60_000, logLevel: "error" as const };
  const db = new PacearrDatabase(config);
  const sessionId = "fixture-session";
  let cookie: string;
  try {
    db.savePlexOwner({ plexId: "fixture-owner", plexToken: "fixture-token", username: "fixture", displayName: "Fixture", email: null, avatarUrl: null });
    db.savePlexSettings({ serverUrl: baseUrl, machineIdentifier: "fixture", token: "fixture-token" });
    db.saveSonarrSettings({ baseUrl, apiKey: "fixture-api-key" });
    db.updateAppSettings({ dryRun: true, onboardingComplete: true, newShowTriageEnabled: false });
    db.saveSonarrLibraryCache([]);
    db.saveRecommendationCache([]);
    const now = new Date().toISOString();
    for (const id of ["session-check", "history-import", "tautulli-session-check", "full-history-reconcile", "rolling-reconcile", "sonarr-library-refresh", "recommendation-refresh", "new-show-triage"]) {
      db.saveJobRunState(id, { lastRunAt: now, lastRunStatus: "success" });
    }
    db.createSession(sessionId, "fixture-owner", new Date(Date.now() + 60_000).toISOString());
    cookie = `pacearr_session=${sessionId}.${signedValue(db.getSessionSecret(), sessionId)}`;
  } finally {
    db.close();
  }

  const child = spawn(process.execPath, ["dist/server/server/index.js"], {
    env: { ...process.env, DATA_DIR: dataDir, PORT: String(appPort), LOG_LEVEL: "info" },
    stdio: ["ignore", "pipe", "pipe"]
  });
  const closed = once(child, "close");
  let output = "";
  let errors = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => { output += chunk; });
  child.stderr.on("data", (chunk: string) => { errors += chunk; });
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    await waitFor(async () => {
      if (!streamConnected || !output.includes("Live Plex playback connection established")) return false;
      try {
        const response = await fetch(`http://127.0.0.1:${appPort}/api/health`, { signal: AbortSignal.timeout(1_000) });
        await response.text();
        return response.ok;
      } catch { return false; }
    }, "configured app health and live Plex connection");

    const response = await fetch(`http://127.0.0.1:${appPort}/api/settings/jobs/history-import/run`, {
      method: "POST", headers: { Cookie: cookie }, signal: AbortSignal.timeout(2_000)
    });
    assert.equal(response.status, 200);
    assert.equal((await response.json() as { triggered: boolean }).triggered, true);
    await waitFor(() => historyRequested && output.includes("History import complete"), "completed history job after stalled error response");
    assert.equal(streamClosed, false);

    // An application with all its work drained should stop promptly, well before
    // either its 50-second deadline or the history request's 60-second timeout.
    timeout = setTimeout(() => child.kill("SIGKILL"), 8_000);
    child.kill("SIGTERM");
    const [code, signal] = await closed;
    assert.equal(signal, null, output + errors);
    assert.equal(code, 0, output + errors);
    await waitFor(() => streamClosed && historyClosed, "released Plex connections");
    assert.match(output, /Shutdown complete/);
  } finally {
    clearTimeout(timeout);
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await closed;
  }
});
