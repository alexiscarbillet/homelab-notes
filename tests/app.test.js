import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createApp } from "../src/app.js";

const DAY_MS = 24 * 60 * 60 * 1000;

async function startApp(t) {
  const directory = await mkdtemp(join(tmpdir(), "homelab-notes-test-"));
  let currentTime = new Date("2026-01-01T12:00:00.000Z");
  const server = createApp({
    dbPath: join(directory, "notes.sqlite"),
    clock: () => new Date(currentTime)
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  t.after(async () => {
    await new Promise((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    });
    await rm(directory, { recursive: true, force: true });
  });

  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    advanceTime(milliseconds) {
      currentTime = new Date(currentTime.getTime() + milliseconds);
    }
  };
}

async function jsonRequest(baseUrl, path, options = {}) {
  const response = await fetch(`${baseUrl}${path}`, {
    ...options,
    headers: {
      ...(options.body ? { "Content-Type": "application/json" } : {}),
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

  const metrics = await jsonRequest(baseUrl, "/metrics");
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
  const health = await jsonRequest(baseUrl, "/healthz");
  const home = await jsonRequest(baseUrl, "/");

  assert.equal(health.response.status, 200);
  assert.deepEqual(health.body, { status: "ok" });
  assert.equal(home.response.status, 200);
  assert.match(home.body, /Homelab/);
});
