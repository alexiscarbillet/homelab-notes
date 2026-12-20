import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createApp, createMetricsServer } from "../src/app.js";
import { resetAuthzMetrics } from "../src/identity.js";

const DAY_MS = 24 * 60 * 60 * 1000;

// What Traefik's passTLSClientCert middleware sends for a personal certificate.
const cert = (role, user) => encodeURIComponent(`Subject="OU=${role},CN=${user}"`);
const as = (user, role = "member") => ({ "X-Forwarded-Tls-Client-Cert-Info": cert(role, user) });
const NOBODY = {};

// fetch keeps connections alive; drop them so close() returns (and the database closes) at once.
function closeServer(server) {
  if (!server.listening) return Promise.resolve();
  return new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
    server.closeAllConnections();
  });
}

async function startApp(t, env = { IDENTITY_REQUIRED: "true" }) {
  const directory = await mkdtemp(join(tmpdir(), "homelab-notes-test-"));
  let currentTime = new Date("2026-01-01T12:00:00.000Z");
  const server = createApp({
    dbPath: join(directory, "notes.sqlite"),
    env,
    clock: () => new Date(currentTime)
  });
  // One hook, in order: hooks run in registration order, and Windows cannot delete an open database.
  t.after(async () => {
    await closeServer(server);
    await rm(directory, { recursive: true, force: true });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");

  return {
    server,
    baseUrl: `http://127.0.0.1:${server.address().port}`,
    advanceTime(milliseconds) {
      currentTime = new Date(currentTime.getTime() + milliseconds);
    }
  };
}

// Requests come from a member's certificate unless the test says otherwise.
async function jsonRequest(baseUrl, path, options = {}, identity = as("bob")) {
  const response = await fetch(`${baseUrl}${path}`, {
    ...options,
    headers: {
      ...(options.body ? { "Content-Type": "application/json" } : {}),
      ...identity,
      ...options.headers
    }
  });
  return {
    response,
    body: response.headers.get("content-type")?.includes("application/json")
      ? await response.json()
      : await response.text()
  };
}

function notePayload(overrides = {}) {
  return {
    title: "Weekend ideas",
    content: "Try a new recipe",
    color: "pink",
    tags: ["home", "ideas"],
    ...overrides
  };
}

test("creates notes, filters by tag, and exposes metrics", async (t) => {
  const { baseUrl } = await startApp(t);
  const created = await jsonRequest(baseUrl, "/api/notes", {
    method: "POST",
    body: JSON.stringify(notePayload({ tags: ["home", " Home ", "ideas"] }))
  });

  assert.equal(created.response.status, 201);
  assert.equal(created.body.note.title, "Weekend ideas");
  assert.deepEqual(created.body.note.tags, ["home", "ideas"]);

  const filtered = await jsonRequest(baseUrl, "/api/notes?tag=HOME");
  assert.equal(filtered.body.notes.length, 1);
  assert.equal(filtered.body.notes[0].id, created.body.note.id);

  const metrics = await jsonRequest(baseUrl, "/metrics", {}, NOBODY);
  assert.match(metrics.body, /homelab_notes_active 1/);
  assert.match(metrics.body, /homelab_notes_trash 0/);
  assert.match(metrics.body, /homelab_notes_db_up 1/);
  assert.match(metrics.body, /homelab_notes_db_size_bytes [1-9]\d*/);
  assert.match(metrics.body, /homelab_notes_db_wal_size_bytes \d+/);
  assert.match(metrics.body, /homelab_notes_db_query_duration_seconds \d/);
});

test("updates note fields and replaces its tags", async (t) => {
  const { baseUrl } = await startApp(t);
  const created = await jsonRequest(baseUrl, "/api/notes", {
    method: "POST",
    body: JSON.stringify(notePayload())
  });
  const updated = await jsonRequest(baseUrl, `/api/notes/${created.body.note.id}`, {
    method: "PUT",
    body: JSON.stringify(notePayload({
      title: "Updated",
      color: "blue",
      tags: ["travel"]
    }))
  });

  assert.equal(updated.response.status, 200);
  assert.equal(updated.body.note.title, "Updated");
  assert.equal(updated.body.note.color, "blue");
  assert.deepEqual(updated.body.note.tags, ["travel"]);
  const tags = await jsonRequest(baseUrl, "/api/tags");
  assert.deepEqual(tags.body.tags, [{ name: "travel", noteCount: 1 }]);
});

test("soft deletes notes and restores them while they are retained", async (t) => {
  const { baseUrl } = await startApp(t);
  const created = await jsonRequest(baseUrl, "/api/notes", {
    method: "POST",
    body: JSON.stringify(notePayload())
  });
  const id = created.body.note.id;

  const removed = await jsonRequest(baseUrl, `/api/notes/${id}`, { method: "DELETE" });
  assert.equal(removed.response.status, 200);
  assert.deepEqual((await jsonRequest(baseUrl, "/api/notes")).body.notes, []);
  assert.equal((await jsonRequest(baseUrl, "/api/trash")).body.notes.length, 1);

  const restored = await jsonRequest(baseUrl, `/api/trash/${id}/restore`, { method: "POST" });
  assert.equal(restored.response.status, 200);
  assert.equal(restored.body.note.deletedAt, null);
  assert.equal((await jsonRequest(baseUrl, "/api/notes")).body.notes.length, 1);
});

test("permanently purges notes after the seven-day retention window", async (t) => {
  const { baseUrl, advanceTime } = await startApp(t);
  const created = await jsonRequest(baseUrl, "/api/notes", {
    method: "POST",
    body: JSON.stringify(notePayload())
  });
  const id = created.body.note.id;
  await jsonRequest(baseUrl, `/api/notes/${id}`, { method: "DELETE" });
  advanceTime(7 * DAY_MS);

  assert.deepEqual((await jsonRequest(baseUrl, "/api/trash")).body.notes, []);
  const restore = await jsonRequest(baseUrl, `/api/trash/${id}/restore`, { method: "POST" });
  assert.equal(restore.response.status, 404);
});

test("rejects invalid note fields without creating a row", async (t) => {
  const { baseUrl } = await startApp(t);
  const invalid = await jsonRequest(baseUrl, "/api/notes", {
    method: "POST",
    body: JSON.stringify(notePayload({ title: "  ", color: "orange" }))
  });

  assert.equal(invalid.response.status, 400);
  assert.equal((await jsonRequest(baseUrl, "/api/notes")).body.notes.length, 0);
});

test("serves the board and health endpoint", async (t) => {
  const { baseUrl } = await startApp(t);
  const health = await jsonRequest(baseUrl, "/healthz", {}, NOBODY);
  const home = await jsonRequest(baseUrl, "/", {}, NOBODY);

  assert.equal(health.response.status, 200);
  assert.deepEqual(health.body, { status: "ok" });
  assert.equal(home.response.status, 200);
  assert.match(home.body, /Homelab/);
});

test("serves the Markdown renderer the page imports", async (t) => {
  const { baseUrl } = await startApp(t);
  const app = await jsonRequest(baseUrl, "/app.js", {}, NOBODY);
  const markdown = await jsonRequest(baseUrl, "/markdown.js", {}, NOBODY);

  assert.match(app.body, /from "\.\/markdown\.js"/);
  assert.equal(markdown.response.status, 200);
  assert.match(markdown.response.headers.get("content-type"), /^text\/javascript/);
  assert.match(markdown.body, /export function renderMarkdown/);
});

test("keeps the notebook to personal certificates and counts refusals", async (t) => {
  resetAuthzMetrics();
  const { baseUrl } = await startApp(t);
  const page = await jsonRequest(baseUrl, "/", {}, NOBODY);
  const anonymous = await jsonRequest(baseUrl, "/api/notes", {}, NOBODY);
  const device = await jsonRequest(baseUrl, "/api/notes", {}, {
    "X-Forwarded-Tls-Client-Cert-Info": encodeURIComponent('Subject="CN=device1"')
  });
  const write = await jsonRequest(baseUrl, "/api/notes", {
    method: "POST",
    body: JSON.stringify(notePayload())
  }, NOBODY);
  const me = await jsonRequest(baseUrl, "/api/me", {}, as("alice", "admin"));
  const metrics = await jsonRequest(baseUrl, "/metrics", {}, NOBODY);

  assert.equal(page.response.status, 200);
  assert.equal(anonymous.response.status, 401);
  assert.match(anonymous.body.error, /certificate/);
  assert.equal(device.response.status, 401);
  assert.equal(write.response.status, 401);
  assert.deepEqual(me.body, { user: { username: "alice", role: "admin" } });
  assert.match(metrics.body,
    /homelab_authz_denied_total\{reason="unauthenticated",action="notes\.api",user="",role=""\} 3/);
  assert.match(metrics.body, /homelab_notes_active 0/);
});

test("admin and member share one notebook with the same rights", async (t) => {
  const { baseUrl } = await startApp(t);
  const admin = as("alice", "admin");
  const member = as("bob");
  const created = await jsonRequest(baseUrl, "/api/notes", {
    method: "POST",
    body: JSON.stringify(notePayload())
  }, admin);
  const id = created.body.note.id;
  const seen = await jsonRequest(baseUrl, "/api/notes", {}, member);
  const edited = await jsonRequest(baseUrl, `/api/notes/${id}`, {
    method: "PUT",
    body: JSON.stringify(notePayload({ title: "Edited by a member" }))
  }, member);
  const removed = await jsonRequest(baseUrl, `/api/notes/${id}`, { method: "DELETE" }, member);
  const restored = await jsonRequest(baseUrl, `/api/trash/${id}/restore`, { method: "POST" }, member);

  assert.equal(created.response.status, 201);
  assert.equal(seen.body.notes.length, 1);
  assert.equal(edited.response.status, 200);
  assert.equal(edited.body.note.title, "Edited by a member");
  assert.equal(removed.response.status, 200);
  assert.equal(restored.response.status, 200);
});

test("with METRICS_PORT, /metrics is only on the metrics server", async (t) => {
  const { server, baseUrl } = await startApp(t, { IDENTITY_REQUIRED: "true", METRICS_PORT: "9464" });
  const metricsServer = createMetricsServer(server);
  metricsServer.listen(0, "127.0.0.1");
  await once(metricsServer, "listening");
  t.after(() => closeServer(metricsServer));
  const metricsUrl = `http://127.0.0.1:${metricsServer.address().port}`;
  const onApp = await jsonRequest(baseUrl, "/metrics", {}, NOBODY);
  const onMetrics = await jsonRequest(metricsUrl, "/metrics", {}, NOBODY);
  const otherPath = await jsonRequest(metricsUrl, "/api/notes");

  assert.equal(onApp.response.status, 404);
  assert.equal(onMetrics.response.status, 200);
  assert.match(onMetrics.body, /homelab_notes_db_up 1/);
  assert.equal(otherPath.response.status, 404);
});

test("the page can be installed: its icon, manifest and images resolve", async (t) => {
  const { baseUrl: base } = await startApp(t);
  const page = await (await fetch(`${base}/`)).text();
  const linked = [...page.matchAll(/<link rel="(?:icon|apple-touch-icon|manifest)" href="([^"]+)"/g)].map((match) => match[1]);
  assert.equal(linked.length, 3);
  const manifest = await (await fetch(`${base}/manifest.webmanifest`)).json();
  for (const path of [...linked, ...manifest.icons.map((icon) => icon.src)]) {
    const response = await fetch(`${base}${path}`);
    assert.equal(response.status, 200, path);
    assert.match(response.headers.get("content-type"), /^(image\/|application\/manifest\+json)/, path);
    await response.arrayBuffer();
  }
});
