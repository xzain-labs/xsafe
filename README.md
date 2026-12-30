# xsafe

Self-hosted web proxy with one egress identity per route, persistent sessions, and a control dashboard.

`xsafe` puts a full browser-side proxy (Ultraviolet service worker) behind a per-route egress: every request for route `us-21` leaves through the WireGuard interface of the `us-21` container, so the destination site sees that config's IP and DNS resolver, not the host's.

```
browser ──► edge (nginx, TLS) ──► app (node: express + UV + wisp) ──► egress-us-21 (WireGuard) ──► internet
                                        │
                                        └── data/ (sessions, stats, history)
```

## What works today (MVP slice)

- One config, one session, one site proxied end to end.
- A built-in `direct` config that needs no WireGuard at all: `/direct/<session>/<target>` egresses from the server itself, with the same sessions, cookie jar and history.
- URL shape `/<config>/<session>/<target>`, e.g. `/us-21/a7f3c9/duckduckgo.com`.
- Per-session server-side records: creation, last seen, request counts, bytes, visited hosts, history.
- Dashboard: create/revoke sessions, copy session URL, live stats, egress IP check.
- Docker Compose with a WireGuard egress container, the app, and nginx in front.
- No secrets in the repo. WireGuard configs live in `secrets/wg/` and are mounted read-only.

Not in this slice (see `SPEC.md` §8): server-side cookie jar, server-side localStorage mirror, multi-config routing from a single app process, auth accounts, per-session quotas.

## Quick start (no WireGuard, dev)

```bash
npm install
cp .env.example .env          # sets XSAFE_CONFIG_ID and a dev admin token
npm run dev                   # http://localhost:8080
```

Open `http://localhost:8080/`, create a session, and use the session URL. Direct egress is used in dev; the container in production puts the app inside the WireGuard network namespace, so no code path needs to change.

## Quick start (Docker, with egress)

```bash
mkdir -p secrets/wg
cp /path/to/us-21.conf secrets/wg/us-21.conf     # never commit this file
cp .env.example .env                             # set XSAFE_ADMIN_TOKEN
docker compose up --build
```

`docker compose` starts:

| service | role |
| --- | --- |
| `egress-us-21` | WireGuard tunnel; the app shares its network namespace |
| `app` | express, Ultraviolet assets, wisp transport, session store |
| `edge` | nginx, TLS termination, routes `/<config>/` to the app |

Check the egress before handing out a session URL: dashboard → **Check egress IP**. It must show the config's expected IP and country.

## Commands

```bash
npm run dev       # run locally on :8080
npm test          # unit + integration tests (node:test)
npm run test:e2e  # headless Chrome end-to-end (needs Chrome installed)
npm run lint      # eslint
```

## Layout

```
src/index.js        http server, static mounts, upgrade routing
src/uv.js           per-session Ultraviolet asset + config serving
src/wisp.js         wisp upgrade handling, byte accounting, host logging
src/sessions.js     session store (atomic JSON persistence)
src/api.js          JSON API for the dashboard
public/dashboard/   dashboard (no build step)
public/launch/      session entry page (registers SW, sets transport)
deploy/nginx.conf   edge config
secrets/            gitignored, WireGuard configs only
```

## Security notes

- A session hash is a bearer credential. Anyone with the URL can use that session and that egress. Treat the URL like a password.
- `XSAFE_ADMIN_TOKEN` protects the dashboard API. Set it in any deployment reachable from outside localhost.
- The proxy is not an open relay: only configs listed in `XSAFE_CONFIGS` are served, and each one must have its egress container running.
- Traffic content is not logged. The store keeps hosts, counts and timings.

See `SPEC.md` for the full design, threat model and roadmap.
