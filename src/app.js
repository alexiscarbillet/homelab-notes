import { createHash, randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { createServer } from "node:http";
import { mkdirSync, readFileSync, statSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { dirname, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { authzMetrics, identityFromRequest, recordDenied } from "./identity.js";

const RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_BODY_BYTES = 1024 * 1024;
const ALLOWED_COLORS = new Set(["yellow", "pink", "blue", "green", "lavender"]);
const PUBLIC_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "../public");
const STATIC_FILES = new Map([
  ["/", ["index.html", "text/html; charset=utf-8"]],
  ["/app.js", ["app.js", "text/javascript; charset=utf-8"]],
  ["/markdown.js", ["markdown.js", "text/javascript; charset=utf-8"]],
  ["/styles.css", ["styles.css", "text/css; charset=utf-8"]],
  ["/favicon.svg", ["favicon.svg", "image/svg+xml"]],
  ["/icon-192.png", ["icon-192.png", "image/png"]],
  ["/icon-512.png", ["icon-512.png", "image/png"]],
  ["/icon-maskable.png", ["icon-maskable.png", "image/png"]],
  ["/apple-touch-icon.png", ["apple-touch-icon.png", "image/png"]],
  ["/manifest.webmanifest", ["manifest.webmanifest", "application/manifest+json; charset=utf-8"]]
]);

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function logError(event, error, request) {
  console.error(JSON.stringify({
    level: "error",
    event,
    method: request.method,
    path: new URL(request.url, "http://localhost").pathname,
    message: error.message
  }));
}

function sendJson(response, status, value) {
  const body = JSON.stringify(value);
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff"
  });
  response.end(body);
}

// Static files are small and immutable per image: keep them in memory with a gzip copy and a
// content ETag, so browsers revalidate with a 304 instead of downloading them on every load.
// Outside production they are re-read on each request, so edits show up without a restart.
const staticCache = new Map();

function loadStatic(filename) {
  let entry = staticCache.get(filename);
  if (!entry || process.env.NODE_ENV !== "production") {
    const body = readFileSync(join(PUBLIC_DIR, filename));
    entry = {
      body,
      gzip: gzipSync(body),
      etag: `"${createHash("sha256").update(body).digest("base64url").slice(0, 27)}"`
    };
    staticCache.set(filename, entry);
  }
  return entry;
}

function sendStatic(response, pathname, request) {
  const file = STATIC_FILES.get(pathname);
  if (!file) {
    return false;
  }
  const [filename, contentType] = file;
  const { body, gzip, etag } = loadStatic(filename);
  const headers = {
    "Content-Type": contentType,
    "Cache-Control": "no-cache",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "Content-Security-Policy": "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
    "ETag": etag,
    "Vary": "Accept-Encoding"
  };
  if (request?.headers["if-none-match"] === etag) {
    response.writeHead(304, headers);
    response.end();
    return true;
  }
  const useGzip = /\bgzip\b/.test(request?.headers["accept-encoding"] ?? "");
  if (useGzip) {
    headers["Content-Encoding"] = "gzip";
  }
  headers["Content-Length"] = (useGzip ? gzip : body).length;
  response.writeHead(200, headers);
  response.end(useGzip ? gzip : body);
  return true;
}

function readDatabasePath(value) {
  if (!value) {
    return join(process.cwd(), "data", "notes.sqlite");
  }
  return value;
}

function createDatabase(dbPath) {
  if (dbPath !== ":memory:") {
    mkdirSync(dirname(resolve(dbPath)), { recursive: true });
  }

  const database = new DatabaseSync(dbPath);
  database.exec(`
    PRAGMA foreign_keys = ON;
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA busy_timeout = 5000;

    CREATE TABLE IF NOT EXISTS notes (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL CHECK(length(trim(title)) BETWEEN 1 AND 120),
      content TEXT NOT NULL CHECK(length(content) <= 20000),
      color TEXT NOT NULL CHECK(color IN ('yellow', 'pink', 'blue', 'green', 'lavender')),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      deleted_at TEXT
    ) STRICT;

    CREATE TABLE IF NOT EXISTS tags (
      id INTEGER PRIMARY KEY,
      name TEXT NOT NULL COLLATE NOCASE UNIQUE
        CHECK(length(trim(name)) BETWEEN 1 AND 30)
    ) STRICT;

    CREATE TABLE IF NOT EXISTS note_tags (
      note_id TEXT NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
      tag_id INTEGER NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
      PRIMARY KEY(note_id, tag_id)
    ) STRICT;
  `);
  return database;
}

function withTransaction(database, callback) {
  database.exec("BEGIN");
  try {
    const result = callback();
    database.exec("COMMIT");
    return result;
  } catch (error) {
    database.exec("ROLLBACK");
    throw error;
  }
}

function pruneUnusedTags(database) {
  database.exec(`
    DELETE FROM tags
    WHERE NOT EXISTS (
      SELECT 1 FROM note_tags WHERE note_tags.tag_id = tags.id
    )
  `);
}

function purgeExpired(database, clock) {
  const cutoff = new Date(clock().getTime() - RETENTION_MS).toISOString();
  const result = database.prepare(
    "DELETE FROM notes WHERE deleted_at IS NOT NULL AND deleted_at <= ?"
  ).run(cutoff);
  if (result.changes > 0) {
    pruneUnusedTags(database);
  }
  return result.changes;
}

function normalizeNote(payload) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new HttpError(400, "A JSON object is required.");
  }

  const title = typeof payload.title === "string" ? payload.title.trim() : "";
  const content = typeof payload.content === "string" ? payload.content : "";
  const color = payload.color ?? "yellow";
  if (title.length === 0 || title.length > 120) {
    throw new HttpError(400, "Title must be between 1 and 120 characters.");
  }
  if (content.length > 20000) {
    throw new HttpError(400, "Note content must be 20,000 characters or fewer.");
  }
  if (typeof color !== "string" || !ALLOWED_COLORS.has(color)) {
    throw new HttpError(400, "Choose one of the available note colors.");
  }
  if (payload.tags !== undefined && !Array.isArray(payload.tags)) {
    throw new HttpError(400, "Tags must be an array of names.");
  }

  const tags = [];
  const seen = new Set();
  for (const rawTag of payload.tags ?? []) {
    if (typeof rawTag !== "string") {
      throw new HttpError(400, "Each tag must be text.");
    }
    const tag = rawTag.trim();
    if (tag.length === 0) {
      continue;
    }
    if (tag.length > 30) {
      throw new HttpError(400, "Tags must be 30 characters or fewer.");
    }
    const key = tag.toLocaleLowerCase("en-US");
    if (!seen.has(key)) {
      tags.push(tag);
      seen.add(key);
    }
  }
  if (tags.length > 12) {
    throw new HttpError(400, "A note can have at most 12 tags.");
  }

  return { title, content, color, tags };
}

async function readJson(request) {
  const contentType = request.headers["content-type"] ?? "";
  if (!contentType.toLowerCase().startsWith("application/json")) {
    request.resume();
    throw new HttpError(415, "Content-Type must be application/json.");
  }

  const declaredLength = Number(request.headers["content-length"] ?? 0);
  if (declaredLength > MAX_BODY_BYTES) {
    request.resume();
    throw new HttpError(413, "Request body is too large.");
  }

  const chunks = [];
  let length = 0;
  for await (const chunk of request) {
    length += chunk.length;
    if (length > MAX_BODY_BYTES) {
      request.resume();
      throw new HttpError(413, "Request body is too large.");
    }
    chunks.push(chunk);
  }

  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new HttpError(400, "Request body must contain valid JSON.");
  }
}

function listNotes(database, { deleted = false, tag = null } = {}) {
  const conditions = [deleted ? "n.deleted_at IS NOT NULL" : "n.deleted_at IS NULL"];
  const parameters = [];
  if (tag && !deleted) {
    conditions.push(`EXISTS (
      SELECT 1
      FROM note_tags filter_nt
      JOIN tags filter_tag ON filter_tag.id = filter_nt.tag_id
      WHERE filter_nt.note_id = n.id AND filter_tag.name = ?
    )`);
    parameters.push(tag);
  }
  const rows = database.prepare(`
    SELECT
      n.id,
      n.title,
      n.content,
      n.color,
      n.created_at,
      n.updated_at,
      n.deleted_at,
      COALESCE(
        json_group_array(t.name) FILTER (WHERE t.name IS NOT NULL),
        '[]'
      ) AS tags
    FROM notes n
    LEFT JOIN note_tags nt ON nt.note_id = n.id
    LEFT JOIN tags t ON t.id = nt.tag_id
    WHERE ${conditions.join(" AND ")}
    GROUP BY n.id
    ORDER BY ${deleted ? "n.deleted_at DESC" : "n.updated_at DESC"}
  `).all(...parameters);

  return rows.map((row) => ({
    id: row.id,
    title: row.title,
    content: row.content,
    color: row.color,
    tags: JSON.parse(row.tags),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    deletedAt: row.deleted_at
  }));
}

function replaceTags(database, noteId, tags) {
  database.prepare("DELETE FROM note_tags WHERE note_id = ?").run(noteId);
  const insertTag = database.prepare(
    "INSERT INTO tags(name) VALUES (?) ON CONFLICT(name) DO NOTHING"
  );
  const selectTag = database.prepare("SELECT id FROM tags WHERE name = ?");
  const linkTag = database.prepare(
    "INSERT INTO note_tags(note_id, tag_id) VALUES (?, ?)"
  );

  for (const tag of tags) {
    insertTag.run(tag);
    const row = selectTag.get(tag);
    linkTag.run(noteId, row.id);
  }
  pruneUnusedTags(database);
}

function fileSizeOrZero(path) {
  try {
    return statSync(path).size;
  } catch (error) {
    if (error.code === "ENOENT") {
      return 0;
    }
    throw error;
  }
}

function noteMetrics(database, dbPath) {
  const queryStart = performance.now();
  database.prepare("SELECT 1").get();
  const queryDuration = (performance.now() - queryStart) / 1000;
  const active = database.prepare(
    "SELECT COUNT(*) AS count FROM notes WHERE deleted_at IS NULL"
  ).get().count;
  const trash = database.prepare(
    "SELECT COUNT(*) AS count FROM notes WHERE deleted_at IS NOT NULL"
  ).get().count;
  return [
    "# HELP homelab_notes_active Number of active notes.",
    "# TYPE homelab_notes_active gauge",
    `homelab_notes_active ${active}`,
    "# HELP homelab_notes_trash Number of notes in the recoverable trash.",
    "# TYPE homelab_notes_trash gauge",
    `homelab_notes_trash ${trash}`,
    "# HELP homelab_notes_db_up Whether the notes database is responding.",
    "# TYPE homelab_notes_db_up gauge",
    "homelab_notes_db_up 1",
    "# HELP homelab_notes_db_size_bytes Size of the SQLite database file.",
    "# TYPE homelab_notes_db_size_bytes gauge",
    `homelab_notes_db_size_bytes ${dbPath === ":memory:" ? 0 : fileSizeOrZero(resolve(dbPath))}`,
    "# HELP homelab_notes_db_wal_size_bytes Size of the SQLite write-ahead log.",
    "# TYPE homelab_notes_db_wal_size_bytes gauge",
    `homelab_notes_db_wal_size_bytes ${dbPath === ":memory:" ? 0 : fileSizeOrZero(resolve(`${dbPath}-wal`))}`,
    "# HELP homelab_notes_db_query_duration_seconds Duration of a simple SQLite health query.",
    "# TYPE homelab_notes_db_query_duration_seconds gauge",
    `homelab_notes_db_query_duration_seconds ${queryDuration}`,
    ""
  ].join("\n") + authzMetrics();
}

function sendMetrics(response, database, dbPath) {
  const body = noteMetrics(database, dbPath);
  response.writeHead(200, {
    "Content-Type": "text/plain; version=0.0.4; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff"
  });
  response.end(body);
}

// Certificate sign-in (src/identity.js, homelab-docs app-identity.md): one shared household
// notebook. Every personal certificate can read and write it; the admin role adds nothing here
// because the app has no admin-only feature. Device certificates and no certificate get 401.
function requireIdentity(request, env, action) {
  const identity = identityFromRequest(request, env);
  if (!identity) {
    recordDenied({
      reason: "unauthenticated",
      action,
      path: new URL(request.url, "http://localhost").pathname
    });
    throw new HttpError(401, "Open this page with your personal lab certificate.");
  }
  return identity;
}

// Only Prometheus metrics, on their own port (METRICS_PORT) so the user port can stay reachable
// from Traefik only.
export function createMetricsServer(app) {
  return createServer((request, response) => {
    const { pathname } = new URL(request.url, "http://localhost");
    try {
      if (request.method === "GET" && pathname === "/metrics") {
        return sendMetrics(response, app.database, app.dbPath);
      }
      return sendJson(response, 404, { error: "Not found." });
    } catch (error) {
      logError("metrics_failed", error, request);
      return sendJson(response, 500, { error: "Internal server error." });
    }
  });
}

function parseNoteId(pathname, pattern) {
  const match = pathname.match(pattern);
  if (!match) {
    return null;
  }
  try {
    return decodeURIComponent(match[1]);
  } catch {
    throw new HttpError(400, "Note ID is not valid URL encoding.");
  }
}

export function createApp({
  dbPath = readDatabasePath(process.env.DB_PATH),
  env = process.env,
  clock = () => new Date()
} = {}) {
  const database = createDatabase(dbPath);
  const separateMetrics = Boolean(env.METRICS_PORT);
  purgeExpired(database, clock);

  const server = createServer(async (request, response) => {
    try {
      const url = new URL(request.url, "http://localhost");
      const { pathname } = url;

      if (request.method === "GET" && pathname === "/healthz") {
        database.prepare("SELECT 1").get();
        return sendJson(response, 200, { status: "ok" });
      }
      if (request.method === "GET" && pathname === "/metrics" && !separateMetrics) {
        return sendMetrics(response, database, dbPath);
      }
      if (pathname.startsWith("/api/")) {
        const identity = requireIdentity(request, env, pathname === "/api/me" ? "me.read" : "notes.api");
        if (request.method === "GET" && pathname === "/api/me") {
          return sendJson(response, 200, { user: { username: identity.user, role: identity.role } });
        }
      }
      if (request.method === "GET" && pathname === "/api/notes") {
        return sendJson(response, 200, {
          notes: listNotes(database, { tag: url.searchParams.get("tag") })
        });
      }
      if (request.method === "GET" && pathname === "/api/tags") {
        const tags = database.prepare(`
          SELECT t.name, COUNT(nt.note_id) AS note_count
          FROM tags t
          JOIN note_tags nt ON nt.tag_id = t.id
          JOIN notes n ON n.id = nt.note_id AND n.deleted_at IS NULL
          GROUP BY t.id
          ORDER BY t.name COLLATE NOCASE
        `).all().map((row) => ({ name: row.name, noteCount: row.note_count }));
        return sendJson(response, 200, { tags });
      }
      if (request.method === "GET" && pathname === "/api/trash") {
        purgeExpired(database, clock);
        return sendJson(response, 200, { notes: listNotes(database, { deleted: true }) });
      }
      if (request.method === "POST" && pathname === "/api/notes") {
        const note = normalizeNote(await readJson(request));
        const id = randomUUID();
        const timestamp = clock().toISOString();
        withTransaction(database, () => {
          database.prepare(`
            INSERT INTO notes(id, title, content, color, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?)
          `).run(id, note.title, note.content, note.color, timestamp, timestamp);
          replaceTags(database, id, note.tags);
        });
        return sendJson(response, 201, {
          note: listNotes(database).find((item) => item.id === id)
        });
      }

      const noteId = parseNoteId(pathname, /^\/api\/notes\/([^/]+)$/);
      if (noteId && request.method === "PUT") {
        const note = normalizeNote(await readJson(request));
        const timestamp = clock().toISOString();
        withTransaction(database, () => {
          const result = database.prepare(`
            UPDATE notes
            SET title = ?, content = ?, color = ?, updated_at = ?
            WHERE id = ? AND deleted_at IS NULL
          `).run(note.title, note.content, note.color, timestamp, noteId);
          if (result.changes === 0) {
            throw new HttpError(404, "Note not found.");
          }
          replaceTags(database, noteId, note.tags);
        });
        return sendJson(response, 200, {
          note: listNotes(database).find((item) => item.id === noteId)
        });
      }
      if (noteId && request.method === "DELETE") {
        const timestamp = clock().toISOString();
        const result = database.prepare(`
          UPDATE notes SET deleted_at = ?, updated_at = ?
          WHERE id = ? AND deleted_at IS NULL
        `).run(timestamp, timestamp, noteId);
        if (result.changes === 0) {
          throw new HttpError(404, "Note not found.");
        }
        return sendJson(response, 200, { deleted: true });
      }

      const restoreId = parseNoteId(pathname, /^\/api\/trash\/([^/]+)\/restore$/);
      if (restoreId && request.method === "POST") {
        purgeExpired(database, clock);
        const result = database.prepare(`
          UPDATE notes SET deleted_at = NULL, updated_at = ?
          WHERE id = ? AND deleted_at IS NOT NULL
        `).run(clock().toISOString(), restoreId);
        if (result.changes === 0) {
          throw new HttpError(404, "Note is not in recoverable trash.");
        }
        return sendJson(response, 200, {
          note: listNotes(database).find((item) => item.id === restoreId)
        });
      }

      if (request.method === "GET" && sendStatic(response, pathname, request)) {
        return;
      }
      return sendJson(response, 404, { error: "Not found." });
    } catch (error) {
      const status = error instanceof HttpError ? error.status : 500;
      if (status >= 500) {
        logError("request_failed", error, request);
      }
      sendJson(response, status, {
        error: status === 500 ? "Internal server error." : error.message
      });
    }
  });

  const purgeTimer = setInterval(() => {
    try {
      purgeExpired(database, clock);
    } catch (error) {
      logError("expired_note_purge_failed", error, { method: "TIMER", url: "/" });
    }
  }, 24 * 60 * 60 * 1000);
  purgeTimer.unref();
  server.database = database;
  server.dbPath = dbPath;
  server.on("close", () => {
    clearInterval(purgeTimer);
    database.close();
  });

  return server;
}
