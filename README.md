# homelab-notes

Shared, self-hosted sticky-style notes. Inspiration: Memos and Kept; clean
custom project, not a fork.

## Features

- Create, edit, and color notes.
- Add category tags and filter the board by tag.
- Move notes to trash and restore them within seven days. Expired notes are
  permanently purged at startup, during trash/restore requests, and daily.
- Store note data in SQLite with write-ahead logging.

## Run locally

Requires Node.js 24 or newer. No package install is needed.

```sh
npm start
npm test
```

Open [http://localhost:8080](http://localhost:8080). The default database is
`./data/notes.sqlite`; set `PORT`, `HOST`, or `DB_PATH` to override the server
port, bind address, or database file location.

## API and operations

- `GET /healthz` checks that the service and database respond.
- `GET /metrics` exposes active/trash counts and database availability, size,
  WAL size, and query duration for Prometheus.
- `GET /api/notes`, `POST /api/notes`, `PUT /api/notes/:id`, and
  `DELETE /api/notes/:id` manage active notes.
- `GET /api/tags` lists tags used by active notes.
- `GET /api/trash` lists recoverable notes;
  `POST /api/trash/:id/restore` restores one.

The container runs as UID/GID `1000:1000`, listens on port `8080`, and stores
the database under `/data`. Mount persistent storage at `/data`. The app has no
separate account system; restrict access at the trusted network/Ingress layer
and enforce the homelab's mTLS policy. Logs are structured JSON and do not
include note contents.

## Remaining

- Integrate this app with the shared GitOps Helm chart and mTLS ingress.
- Validate the app's visual behavior and accessibility on supported devices.
- Add the app to the homelab's backup/restore procedure and verify a restore.
