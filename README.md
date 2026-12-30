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
cp /path/to/us-21.conf configs/us-21.conf   # never commit this file
./scripts/up.sh                             # builds, then starts; always
```

`./scripts/up.sh` is the supported path. It always passes `--build`, because
running `docker compose up -d` against a stale image is the one mistake that
makes a `git pull` look like it changed nothing. If you prefer compose directly,
use `docker compose up -d --build` — every time, not only the first.

The entrypoint is baked into the image and invoked through `/bin/sh`, so a
missing exec bit or a restrictive umask on the host can never stop a container
from starting. Application code needs the rebuild that `up.sh` always does.

`scripts/up.sh` also reads the Docker socket's group id into `XSAFE_DOCKER_GID`
(the provisioner needs it, and `docker compose` refuses to start without it).
It is written into `.env`, so later `docker compose ps/logs/down` calls work.
If you run compose by hand, export it yourself:

```bash
export XSAFE_DOCKER_GID=$(stat -c %g /var/run/docker.sock)
```

The dashboard token: set `XSAFE_ADMIN_TOKEN` in `.env`, or leave it empty and
the router generates one on first start into `data/.admin-token` (mode 0600,
owned by the container's app user). Read it with the form that works whatever
your host uid is:

```bash
docker compose exec router cat /data/.admin-token
```

`docker compose` starts:

| service | role |
| --- | --- |
| `egress-us-21` | WireGuard tunnel; the app shares its network namespace |
| `app` | express, Ultraviolet assets, wisp transport, session store |
| `edge` | nginx, TLS termination, routes `/<config>/` to the app |

Check the egress before handing out a session URL: dashboard → **Check egress IP**. It must show the config's expected IP and country.

## Ports and HTTPS

The default run publishes **80 only**, because a fresh box often already has
something on 443 (tailscale serve, another reverse proxy) and a first run
without a domain does not need TLS. The dashboard is then at
`http://SERVER_IP/`.

For a real domain with automatic certificates:

```bash
# .env
XSAFE_DOMAIN=xsafe.example.com

docker compose -f docker-compose.yml -f deploy/tls.yml up -d
```

Caddy gets and renews the certificate itself; DNS must point at the box and
both 80 and 443 must be reachable from the internet.

Overrides, when the defaults collide with something already running:

| Variable | Default | Use |
| --- | --- | --- |
| `XSAFE_HTTP_PORT` | `80` | move plain HTTP |
| `XSAFE_HTTPS_PORT` | `443` | move HTTPS (only with `deploy/tls.yml`) |
| `XSAFE_BIND_IP` | `0.0.0.0` | bind to one address instead of every interface |
| `<data>/blocklist.txt` | 18 starter domains | destination blocklist; edit and it reloads on the next request |

### Caddy will not start

`unrecognized global option: encode` means the site address expanded to nothing.
The default `deploy/Caddyfile` uses a literal `:80`, so this only happens if you
selected the TLS config without a domain: set `XSAFE_DOMAIN` in `.env` before
using `deploy/tls.yml`, or drop the `-f deploy/tls.yml`.

### "address already in use" on 443

`failed to bind host port 0.0.0.0:443/tcp: address already in use` means another
process owns 443 on some interface — on Ubuntu with Tailscale that is usually
`tailscaled` on the tailscale address. A wildcard bind collides with it. Fix by
either not publishing 443 (the default), setting `XSAFE_HTTPS_PORT=8443`, or
setting `XSAFE_BIND_IP` to the address you actually want. Check with:

```bash
sudo ss -ltnp | grep -E ':80|:443'
```

## Volume ownership

`./data` is written by the container's `node` user. The image entrypoint starts
as root, creates and chowns `/data` (and the internal token, mode 0600), then
drops to `node` before running the app — the process itself is never root. If
you run the image with `--user`, that user must own `./data`, and the
entrypoint says so plainly instead of failing with EACCES.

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
