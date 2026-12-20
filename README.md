# homelab-notes

Shared, self-hosted sticky-style notes. Inspiration: Memos and Kept; clean
custom project, not a fork.

## Features

- Create, edit, and color notes.
- Write notes in Markdown: headings, bold, italic, lists, task lists (tick them
  on the note), links, quotes, code and tables, with a preview in the editor.
  The renderer (`public/markdown.js`) builds DOM nodes and never uses
  `innerHTML`; links keep only http, https and mailto addresses.
- Add category tags and filter the board by tag.
- Move notes to trash and restore them within seven days. Expired notes are
  permanently purged at startup, during trash/restore requests, and daily.
- Store note data in SQLite with write-ahead logging.
- One shared household notebook, opened with each person's household client
  certificate (no passwords). Admin and members have the same rights: the app
  has no admin-only feature.

## Run locally

Requires Node.js 24 or newer. No package install is needed.

In the homelab, Traefik checks the household client certificate and passes its
name (CN) and role (OU) to the app; `src/identity.js` (the same file in every
homelab app) reads them only when `IDENTITY_REQUIRED=true`. Locally, pretend to
be someone instead:

```sh
DEV_IDENTITY=member:alice npm start
npm test
```

Open [http://localhost:8080](http://localhost:8080). The default database is
`./data/notes.sqlite`; set `PORT`, `HOST`, or `DB_PATH` to override the server
port, bind address, or database file location. With `METRICS_PORT` set,
`/metrics` is served only on that port.

## API and operations

- `GET /healthz` checks that the service and database respond.
- `GET /metrics` exposes active/trash counts and database availability, size,
  WAL size, and query duration for Prometheus, plus `homelab_authz_denied_total`.
- `GET /api/me` returns the person and role from the certificate. Every `/api/`
  route answers 401 without a personal certificate.
- `GET /api/notes`, `POST /api/notes`, `PUT /api/notes/:id`, and
  `DELETE /api/notes/:id` manage active notes.
- `GET /api/tags` lists tags used by active notes.
- `GET /api/trash` lists recoverable notes;
  `POST /api/trash/:id/restore` restores one.

The container runs as UID/GID `1000:1000`, listens on port `8080`, and stores
the database under `/data`. Mount persistent storage at `/data`. The app has no
account system of its own: the person comes from the client certificate, so
keep the user port reachable from Traefik only. Logs are structured JSON and do not
include note contents.

## Remaining

- Integrate this app with the shared GitOps Helm chart and mTLS ingress.
- Validate the app's visual behavior and accessibility on supported devices.
- Add the app to the homelab's backup/restore procedure and verify a restore.

## Tracing

The image starts with `node --import ./tracing.mjs server.js`. `tracing.mjs` (the same file in
every homelab app) loads OpenTelemetry only when `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` is set,
which the `homelab-app` chart does (`tracing.enabled`, on by default). It then traces every
incoming request except `/healthz` and `/metrics` as a child of Traefik's span, and every outgoing
`fetch()`, and sends the spans to VictoriaTraces (OTLP/protobuf). Without the variable, for
example with `npm start` on a laptop, it does nothing. The OpenTelemetry packages are the only
runtime dependencies (`package-lock.json`); CI scans them and the image with Trivy. Details:
homelab-docs `docs/observability.md#traces`.
