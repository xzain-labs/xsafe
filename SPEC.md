# xsafe specification

Status: draft for review. Scope of this document: what xsafe is, how it is built, what is guaranteed, what is explicitly not, and in what order the remaining work lands.

Version 0.1 — 30 December 2026.

---

## 1. Problem

A normal proxy hands out one egress IP for everyone. A user who needs several separate identities (work, personal, a client, a country-specific test) ends up either with several proxies or with shared state that leaks between identities: one cookie jar, one history, one fingerprint.

Commercial services in this space (CroxyProxy is the reference the project was scoped against) solve it with a browser-side rewriting proxy: a service worker rewrites HTML, CSS, JS and headers inside the browser, and a WebSocket transport (Wisp) carries the requests out through the operator's server. Sessions are addressable by URL.

xsafe takes that engine and adds the part those services keep closed: **one egress per route, chosen by config**, plus **session state that belongs to the session, not to the browser**.

## 2. Goals

1. `/<config>/<session>/<target>` addresses a proxied page: the config decides the egress, the session decides the state.
2. Session state survives: closing the browser and reopening the same URL later restores the same cookies and site storage.
3. Every session is observable: requests, bytes, hosts, timing, last seen.
4. One command brings the stack up; one config file per egress; no secrets in git.
5. The dashboard covers analysis, editing, monitoring and quality checks — enough to run the thing without a shell.

## 3. Non-goals

- Beating fingerprinting-protected sites. A browser-side proxy has a different JS runtime, canvas, WebRTC and TLS stack than the destination expects. Sites that hard-check these will break, as they break every product in this class.
- Anonymity guarantees. xsafe hides the host's IP from the destination; it does not hide the destination from the host, and it does not defend the operator against legal process.
- Being an open proxy. Only whitelisted configs are served, and only to people holding a session hash.

## 4. Architecture

### 4.1 Components

```
                    ┌──────────────────────────────────────────────┐
   browser          │ edge (nginx)                                 │
   ────────────────►│  TLS, /<config>/… → app, / → app             │
                    └───────────────┬──────────────────────────────┘
                                    │ http
                    ┌───────────────▼──────────────────────────────┐
                    │ app (node)                                   │
                    │  express: launcher, UV assets, dashboard API │
                    │  wisp:   WebSocket transport, byte accounting│
                    │  store:  sessions, stats, history (JSON)     │
                    └───────────────┬──────────────────────────────┘
                                    │ shares network namespace
                    ┌───────────────▼──────────────────────────────┐
                    │ egress-<config> (WireGuard)                  │
                    │  wg0 = the config's tunnel, kill switch on   │
                    └───────────────┬──────────────────────────────┘
                                    │
                                 internet
```

### 4.2 Why the app lives inside the egress namespace

WireGuard is a routing decision, not an API call. Making the egress per-request inside one process needs policy routing per destination, which is fragile and leaks on DNS. Instead each config gets its own WireGuard container, and the app instance for that config runs with `network_mode: "service:egress-<config>"`. Every socket the app opens — including the Wisp upstream connections — leaves through that tunnel. There is no code path that can accidentally bypass it, because there is no other route in that namespace.

Cost: one app process per config. At MVP scale that is one pair of containers per config; §8.4 covers collapsing it to a single app process with per-config namespaces.

### 4.3 Rewriting engine

Ultraviolet (v3) does the rewriting. It is a service worker: it intercepts fetches under its scope, decodes the target URL, and rewrites HTML (parse5), CSS, JS (meriyah + astring), and response headers (CSP, COEP/COOP, frame options). The client bundle patches `fetch`, `XMLHttpRequest`, `WebSocket`, `history` and the like inside proxied pages so site scripts keep working.

The transport is Wisp over WebSocket, served by `@mercuryworkshop/wisp-js` (which replaced `wisp-server-node` after its authors deprecated it for security and stability reasons; the server API is a documented drop-in) and driven by `@mercuryworkshop/bare-mux` with the Epoxy transport. Wisp carries raw TCP; TLS to the destination is terminated in the browser's WASM, so the app never holds destination plaintext.

### 4.4 Per-session Ultraviolet scope

Ultraviolet's config declares a `prefix`, and its service worker only handles URLs under that prefix. Two sessions in the same browser need two prefixes, so the app serves the Ultraviolet bundle per session:

- `/<config>/<session>/uv/sw.js` — the stock worker (`dist/sw.js`), whose relative `importScripts('uv.bundle.js')` / `importScripts('uv.config.js')` resolve inside the session directory.
- `/<config>/<session>/uv/uv.config.js` — generated per request, with `prefix: "/<config>/<session>/service/"`.
- `/<config>/<session>/uv/*` — everything else from the package.

The launcher registers the worker with `scope: "/<config>/<session>/"`, sets the bare-mux transport to `wss://<host>/<config>/<session>/wisp/`, and navigates to `<prefix><encode(target)>`. Because the worker is registered per scope, a second session is a second worker: independent cookie jar, independent caches, no cross-talk.

### 4.5 Direct egress (no config)

Traffic with no tunnel config in the path egresses straight from the server. That case is first-class, not a fallback:

- The config id `direct` is always present in the registry, even with an empty `configs/` directory. It has no container, no `.conf` file, and no expected IP.
- The router serves it in-process: it builds the same worker app (launcher, engine assets, session routes, cookie jar, internal API) at `/direct`, so the direct session has its own hash, cookie jar, history and stats, exactly like a tunnelled one.
- `/direct/duckduckgo.com` creates a session and redirects to `/direct/<hash>/duckduckgo.com`; `/direct/<hash>/…` proxies; `/direct/<hash>/wisp/` is handled by the router's own upgrade path.
- The provisioner never creates a container for `direct`; a `direct.conf` in `configs/` is ignored with a log line, because the name is reserved.
- `POST /api/egress-check {config:"direct"}` returns the server's own egress identity, which is the useful check here: it must match the box, not a VPN.

### 4.6 URL scheme

| Path | Serves |
| --- | --- |
| `/<config>/<session>/<target…>` | launcher (HTML) for that session, target optional |
| `/<config>/<session>/service/<encoded>` | handled by the session's service worker |
| `/<config>/<session>/uv/*`, `epoxy/*`, `baremux/*` | proxy engine assets |
| `/<config>/<session>/wisp/` | Wisp WebSocket upgrade |
| `/direct/…` | built-in direct egress: same routes, no tunnel (§4.5) |
| `/api/*` | dashboard API |
| `/` | dashboard |

Canonicalisation: `/us/duckduckgo.com` (config alias, no session) creates a session, picks the config, and redirects to `/us-21/<hash>/duckduckgo.com`. The hash is 128 random bits, base32, lowercase, 26 chars, checked against `^[a-z0-9]{8,64}$` on every route.

### 4.7 Edge, ports and container user

- **Edge.** Caddy terminates TLS and proxies to the router. Two configs, chosen by `XSAFE_CADDYFILE`: `deploy/Caddyfile` is a literal `:80` site for a first run, `deploy/Caddyfile.tls` is `{$XSAFE_DOMAIN}` for automatic certificates. They are split because an env-driven address with a default (`{$XSAFE_DOMAIN::80}`) is empty-but-set under docker compose, which collapses the site block and makes Caddy read the next line as a global option — that is a real failure this project hit, so the default config has no variable in its address. Both files are validated with `caddy validate` in the test suite when a caddy binary is available, plus structural checks that no site directive sits at global scope.
- **Ports.** Only `80` is published by default. `443` lives in `deploy/tls.yml`, added with a second `-f`, because a fresh Ubuntu box frequently has something on 443 already (Tailscale's `tailscaled`, another reverse proxy) and a wildcard bind collides with a specific-address listener. `XSAFE_HTTP_PORT`, `XSAFE_HTTPS_PORT` and `XSAFE_BIND_IP` override the defaults; the README documents the collision and how to inspect it with `ss -ltnp`.
- **Docker access.** Only the provisioner talks to the daemon, and it does so through the socket, not through uid: it drops to `node` like every other process and joins the socket's group. `group_add` alone is not enough because gosu replaces supplementary groups with the target user's, so the entrypoint creates the group with the host's GID and adds `node` to it. The variable is passed twice on purpose: `group_add` for the container's supplementary groups, and `environment:` so the entrypoint can actually see it — compose interpolates `group_add` on the host and does not export the value into the container, which is exactly how the socket stayed unreadable through three attempts. If the socket is present and the variable is empty inside a provisioner, the entrypoint says so on stderr rather than continuing quietly. `docker compose` refuses to start the provisioner without `XSAFE_DOCKER_GID`, which is deliberate: a provisioner that cannot read the socket is the failure this guards, and a silent one costs a debugging round. `scripts/up.sh` resolves and persists the value, so normal use never has to think about it.
- **Container user.** The app must not run as root, but a named or host-mounted volume at `/data` arrives root-owned and masks the image's build-time `chown`. The entrypoint therefore starts as root, creates `/data`, `/data/wg` and the internal token (0600), chowns them to `node`, then `exec gosu node:node` for the real process. If the container is started with `--user` and cannot write `/data`, it exits with a plain explanation instead of an EACCES stack.
- **Entrypoint delivery.** The entrypoint is baked into the image and invoked as `/bin/sh /usr/local/bin/xsafe-entrypoint`. It was briefly bind-mounted from the repo to make entrypoint fixes rebuild-free; that was dropped after a fresh clone without the exec bit produced `exec: "/usr/local/bin/xsafe-entrypoint": permission denied` from runc on a real machine. A rebuild-free mount is only worth having if it cannot fail on a clean clone, and this one could. Invoking through `/bin/sh` also removes the mode dependency entirely, in every path.

### 4.8 Startup failure modes

Every way an app container can exit on a clean Ubuntu box, what it needs, and what it does now. Three of these only appeared on a real machine, so each one is listed with the condition that triggers it.

| Condition | What it needs | Behaviour now |
| --- | --- | --- |
| `/data` exists but is root-owned (bind mount or fresh volume) | entrypoint runs as root, chowns, then `gosu node` | fixed automatically; 0600 token file owned by `node` |
| container started with `--user` and `/data` not writable by it | that uid must own the mount | exits 1 with one line naming the path; no restart loop of stack traces |
| `/configs` mounted read-only | never write it | entrypoint does not touch it; router lists zero configs; provisioner logs `configs_unreadable` and continues |
| internal token not yet created (router boots first) | a shared secret | provisioner creates `data/.internal-token` (0600); router re-reads it lazily instead of calling workers with an empty header; workers answer 403 until it exists, which shows as "offline" in the dashboard, not a crash |
| `XSAFE_ADMIN_TOKEN` empty | a token for the dashboard | one is generated into `data/.admin-token` (0600) and its path is logged; the API is never open |
| Docker socket not mounted | `/var/run/docker.sock` | provisioner logs `docker_socket_missing` with the fix and retries every 30s; it does not exit |
| Docker socket present but unreadable (`EACCES`) | the process must be in the socket's group | `scripts/up.sh` reads the socket's GID (`stat -c %g`, `getent group docker` fallback), exports `XSAFE_DOCKER_GID` and persists it in `.env`; compose adds it to the provisioner only; the entrypoint turns it into a real group membership before dropping privileges (gosu replaces supplementary groups, so `group_add` alone would be dropped); provisioner logs `docker_socket_denied` with the fix and retries instead of crash-looping |
| host paths for `/data` or `/configs` unresolvable | the compose bind mounts | provisioner exits 1 naming `XSAFE_HOST_DATA_DIR` / `XSAFE_HOST_CONFIGS_DIR` as the override |
| port already in use on the host | a free port | Docker reports the bind failure; README documents `XSAFE_HTTP_PORT`, `XSAFE_HTTPS_PORT`, `XSAFE_BIND_IP` and `ss -ltnp` |
| Caddy config rejected | a valid Caddyfile | both Caddyfiles are validated with `caddy validate` in the test suite |
| worker started without `XSAFE_CONFIG` | the provisioner always sets it | exits 1 with the variable name |
| session store file corrupt | a readable JSON document | the bad file is renamed `*.corrupt-<ts>` and the store starts empty; nothing exits |
| egress or worker image absent on a fresh box | a pull | the provisioner pulls it itself, logging `image_pull_started` then `image_pull_finished` with layer count, size and duration; a failed pull logs once and backs off instead of repeating every five seconds |
| stale image after a pull | a rebuild | `scripts/up.sh` always builds; the dashboard footer shows the build SHA so a stale image is visible |

### 4.9 Provisioner retry behaviour

The provisioner polls the configs directory every five seconds. Three rules keep that from turning into a log flood, which is what a single missing image produced on a real box (hundreds of identical lines hiding everything else):

1. **Images first.** Both images are checked before any container is created, and a missing one is pulled. Pull progress is one line at the start and one at the end, with layers, megabytes and seconds. A pull failure logs once and backs off; nothing else is attempted until it clears.
2. **Backoff per config.** A failing config is retried on 5s → 10s → 20s … capped at five minutes. Its error is logged on the first failure, again only when the message changes or the backoff doubles, and never on every tick. A success resets the gate.
3. **Normalise on change.** The WireGuard normalisation runs when the source file's hash changes, not on every attempt. The normalised file, its hash and the summary are cached in memory for the life of the process.

**Image identity, not just config identity.** Workers and egress containers are created through the Docker API, so `docker compose up` never recreates them: they outlive every rebuild and keep running old code while the router (which compose does recreate) runs new code. The provisioner therefore compares each container's `ImageID` with the id of the image it would create from now, and recreates the container when they differ, logging `worker_recreated {reason: "image"}` or `egress_recreated {reason: "image"}` with both ids. This runs on every tick, so the first tick after a restart reconciles everything. A recreated egress container also forces its worker to be recreated, because the worker lives in the egress container's network namespace and would otherwise be attached to nothing. An unknown image id on either side never causes a recreate, so a failed inspect cannot put the stack into a restart loop.

Steady state after a successful start is silent: one `provisioner_ready`, then `image_pull_*` only if an image was missing, `config_normalised` only if the file changed, `egress_created` / `worker_created` once per config, and `egress_verified` (or `egress_leak_detected`) after the check. The five-second tick prints nothing while everything matches.

## 5. Sessions

### 5.1 Record

```json
{
  "hash": "k3f9c2m8p1q7r4t6v8x2z5",
  "config": "us-21",
  "label": "work",
  "createdAt": "2026-12-30T13:14:00.000Z",
  "lastSeenAt": "2026-12-30T13:20:11.000Z",
  "revoked": false,
  "stats": { "requests": 0, "connects": 12, "bytesUp": 9182, "bytesDown": 421337 },
  "hosts": { "duckduckgo.com": 9, "cdn.example.net": 3 },
  "history": [{ "ts": "2026-12-30T13:20:11.000Z", "host": "duckduckgo.com", "path": "/?q=instinct" }]
}
```

Persistence is a single JSON document (`data/store.json`), written atomically (temp file + rename) and debounced to at most one write per second. That is deliberate: it keeps the MVP dependency-free and crash-safe. §8.3 replaces it with SQLite behind the same interface (`SessionStore` in `src/sessions.js`).

### 5.2 Lifecycle

- Created by `POST /api/sessions` or by a friendly URL without a hash.
- Revoked by `POST /api/sessions/:hash/revoke` — the hash stops routing immediately, the record stays for audit.
- Deleted by `DELETE /api/sessions/:hash` — record removed.
- `lastSeenAt` updates on every proxied request and every Wisp connection.

### 5.3 State ownership today

| State | Where it lives now | Where it must live (target) |
| --- | --- | --- |
| Cookies of proxied sites | browser, inside the session's service worker jar | server, per session |
| localStorage / IndexedDB | browser, under the proxy origin | server mirror, per session |
| History / stats | server | server |
| Fingerprint (UA, viewport) | browser | unchanged, documented as a known tell |

This is the biggest gap between "the session URL works in any browser" and what the product promises. §8.1 and §8.2 close it.

## 6. Egress and leak behaviour

- The WireGuard container holds the only route out. Its kill switch (WireGuard `AllowedIPs = 0.0.0.0/0` plus the container's default route) means a dropped tunnel drops traffic rather than falling back to the host.
- DNS resolves inside the tunnel, so the destination resolver is the VPN's, not the host ISP's. The quality check is a DNS-leak test run inside a session: `dnsleaktest.com` must show the config's resolver and IP.
- `POST /api/egress/check` fetches an IP echo service from inside the app process, i.e. through the tunnel, and returns the observed IP, country and ASN. The dashboard shows it as a pass/fail against the config's expected values from `configs.json`.

### 6.1 Provider configs that pin a routing table

Proton ships client configs shaped like this:

```ini
[Interface]
PostUp = ip rule add to 1.1.1.1 lookup main prio 4998
PostUp = ip rule add to 1.0.0.1 lookup main prio 4998
MTU = 1280
Table = 51820
Address = 10.2.0.2/32, 2a07:b944::2:2/128
[Peer]
AllowedIPs = 0.0.0.0/0, ::/0
Endpoint = 185.236.200.242:51820
```

`Table = 51820` makes `wg-quick` install its routes into table 51820, and the `ip rule` hooks send DNS to 1.1.1.1 / 1.0.0.1 through the main table. That pairing only works inside Proton's own app, which adds the matching `ip rule` entries. Under plain `wg-quick` nothing points at table 51820, so the container keeps using its default route and **egresses from the host** — the worst failure mode, because pages load and the only symptom is an egress IP that is the server's own.

**Earlier versions of this spec did not handle this class of config.** The provisioner mounted the file as-is; a Proton config of this shape would have looked healthy and leaked.

What the provisioner does now (`src/wireguard.js`), before any container is created:

1. **Drops `Table =`** so `wg-quick` installs the default route in `main`. One routing table, the same on every provider variant.
2. **Drops `PostUp`/`PostDown`/`PreUp`/`PreDown` lines that call `ip rule`, `ip route`, `iptables` or `nft`.** Provider-app glue; in our namespace it would route DNS around the tunnel, which is a leak by construction. Nothing is allowed to route around the tunnel.
3. **Keeps** `Address`, `MTU`, `PrivateKey`, `Peer` fields, `PersistentKeepalive` — everything that defines the tunnel itself.
4. Writes the result to `<data>/wg/<config>.conf` (mode 0600) and mounts *that* into the egress container. The original file is never mounted and never modified. The container's config hash comes from the normalised text, so editing the original re-provisions.
5. Logs `config_normalised` with what was removed, and `config_not_full_tunnel` when `AllowedIPs` does not claim `0.0.0.0/0`.

DNS: Docker's embedded resolver (127.0.0.11) lives inside the shared namespace and forwards through the container's routes, so queries leave through the tunnel. No provider DNS hook is needed, and none of the bypass rules survive to send them elsewhere.

**The tunnel is never assumed to be up.** After the worker starts, the provisioner calls the worker's own `POST /internal/egress-check` — the worker lives in the egress container's namespace, so the answer is that config's real exit — and compares it with the host's public IP, measured from the provisioner's namespace:

| Result | Status | Meaning |
| --- | --- | --- |
| IP differs from the host | `ok` | tunnel carries traffic |
| IP equals the host | `leak` | config is not active; reported as a failure, dashboard shows red |
| no answer | `unknown` | tunnel or worker not ready; also a failure, not a pass |

Status is written to `<data>/egress-<config>.json` and surfaced in the dashboard per config, with the normalisation note next to it. A verification is cached for 10 minutes per config hash so the poll loop does not hammer the IP services.

Regression cover: unit tests feed exactly this Proton shape and assert that `Table` is gone, no `ip rule`/`lookup main` survives, `AllowedIPs`, `MTU`, `Address` and `Endpoint` are intact, that normalisation is idempotent, and that a split-tunnel config is not mistaken for a full tunnel.

### 6.2 Name resolution

A tunnel that carries packets but not names is not a tunnel. The first real browser session on the reference machine returned a local filter's block page for `duckduckgo.com` while the egress IP was correct, which exposed two failures at once: sites blocked by the local resolver are unreachable, and every hostname is visible to the local network and the ISP.

Cause: a container's `/etc/resolv.conf` points at Docker's embedded resolver `127.0.0.11`. `dockerd` answers those queries from the **host** namespace with the host's resolvers, so resolution happens outside the tunnel even though the traffic does not.

Design:

1. **Resolution inside the tunnel.** For the `worker` role the entrypoint rewrites `/etc/resolv.conf` before dropping privileges, replacing the Docker resolver with real upstream resolvers: `XSAFE_DNS_SERVERS` if set, else the `DNS =` line of the WireGuard config, else `1.1.1.1`, `9.9.9.9`, `8.8.8.8`. The worker shares the egress container's network namespace, so those queries are routed through the tunnel by the kernel. No relay process, no extra capability, no port binding.
2. **Fail closed.** If the resolver list still contains `127.0.0.11` when a worker starts, it logs `dns_leak_risk` and exits non-zero instead of proxying. There is no silent fallback because there is no other resolver left in the file. The `direct` config is deliberately exempt: it egresses from the host and keeps the host's resolver.
3. **Provable.** `GET /internal/dns-status` reports the resolvers in force and whether Docker's is among them; `POST /internal/dns-check {name}` resolves a name and returns the answer, the resolvers and the timing. The provisioner records both in `<data>/egress-<config>.json` and marks the config `dns-leak` — a failure state, shown red in the dashboard — if the embedded resolver is still in play. The dashboard shows the resolver list next to the egress IP for every tunnelled config.

Limits, stated plainly: the upstream resolver sees the queries (as with any VPN), and a provider that hijacks UDP/53 changes which resolver answers. TCP fallback and DoH are out of scope for this slice.

## 7. Security model

- **Session hash = bearer token.** Possession is authority. The hash is not guessable (128 bits) and is not derived from anything. Logs show the first 6 characters only.
- **Admin token.** `XSAFE_ADMIN_TOKEN` gates every `/api` route with `Authorization: Bearer`. Empty token = dev mode, and the server refuses to start with an empty token when `NODE_ENV=production`.
- **No open relay.** Only configs in the registry are routable; unknown config → 404. The Wisp endpoint requires a valid, non-revoked session.
- **Upstream surface.** Wisp is raw TCP: a session can reach any host:port the tunnel allows. Controls in place: destination port whitelist (80/443 by default, `XSAFE_WISP_PORTS` to widen), hostname blacklist for loopback, RFC1918, link-local (including the 169.254.169.254 metadata service) and IPv6 ULA — so the proxy cannot be used to reach the host's own network; per-config concurrency cap of 256 Wisp connections. `XSAFE_WISP_ALLOW_PRIVATE=1` lifts the hostname blacklist for local testing only. Bandwidth quotas and a per-session connection cap remain §8.5.
- **Content is not logged.** Hosts, counts, byte totals, timings only. No URLs with query strings by default (`XSAFE_LOG_QUERY=1` to include them).
- **Headers.** COOP `same-origin` and COEP `require-corp` are set on all responses, which the service worker and the WASM transport need.
- **Secrets.** `secrets/` is gitignored except for a README. WireGuard configs are mounted read-only into the egress container and never read by the app.

Threat model, briefly: the operator is trusted; the host network is not trusted with destination traffic; a session holder is untrusted beyond their own session; another session's state must never be readable, which is why the service worker scope, and later the server jar, are keyed by hash.

## 8. Roadmap

Ordered by what unblocks the product claim.

### 8.1 Server-side cookie jar (next)

Ultraviolet's service worker accepts a config hook: `uv.sw.js` calls `this.config.construct(core, "service")` when the config defines `construct`. The cookie store is reached as `core.cookie.db()`, which is async, so a server-backed implementation is a drop-in:

1. `config.construct = (core, where) => { core.cookie = new RemoteCookieJar(sessionHash); }`.
2. `RemoteCookieJar` implements `db()`, `get()`, `set()`, `delete()`, `serialize()` against `GET/PUT /api/sessions/:hash/cookies`.
3. Server side: a per-session jar keyed by (domain, path, name), with the usual RFC 6265 matching rules; `Set-Cookie` parsing stays in the worker, the server stores the parsed result.

Status: the jar itself is built and tested — `src/cookies.js` (domain/path/secure matching, Set-Cookie parsing, expiry pruning, replace-by-key) plus the session-scoped endpoints `GET/POST/DELETE /<config>/<session>/_cookies`, with unit and integration coverage. The service-worker side (`construct` → `core.cookie`, using `db()`, `getCookies()`, `setCookies()`, `serialize()`) is written but **switched off**: enabling it made proxied pages stop rendering in the end-to-end run, so it ships disabled until the Ultraviolet cookie surface is verified against a real page. Until then the per-scope browser jar is what serves requests.

### 8.2 Server-side localStorage mirror

`localStorage` is synchronous, so it cannot call the network on access. Design:

1. On every proxied document, the worker injects a shim before site scripts run that replaces `window.localStorage` and `window.sessionStorage` with a `Proxy` over an in-memory map.
2. The map is hydrated from `GET /api/sessions/:hash/storage?origin=<target origin>` before first paint, and every write is posted to `PUT` in the background (last-write-wins, 250 ms debounce).
3. Namespacing is per target origin, so proxied sites stop sharing one storage bucket — a bug the stock setup has today.
4. IndexedDB gets the same treatment later, through the worker's `idb` usage.

Known window: a write followed by an immediate browser kill can lose the last change. Accepted; documented in the UI.

### 8.3 Store backend

Replace the JSON document with SQLite (`node:sqlite`) behind the existing `SessionStore` interface: sessions, session_hosts, session_history, session_cookies, session_storage tables. Enables retention policies and cheap queries at scale.

### 8.4 Multi-config without multi-app

One app process, one WireGuard container per config, and the app opens its upstream sockets inside the right namespace via `setns` on a per-request basis, or through a small per-config egress sidecar that speaks a local socket protocol. Until then: one app per config, compose file generated per config.

### 8.5 Abuse controls

Port allowlist for Wisp (80/443 plus an opt-in list), per-session bandwidth quota, per-config concurrency ceiling.

**EasyList engine (not built).** The next step for the blocker is a real filter engine: ABP syntax (`||domain^`, path globs, `$third-party`, `$script`, `$image`, `$domain=`, `@@` exceptions), cosmetic rules with `##`, `#@#` and `#?#` procedural selectors, EasyList/EasyPrivacy/annoyance list ingestion with periodic updates, and a per-session hit log so a broken site can be diagnosed. That is a separate piece of work: an engine plus its tests is days, list hosting and update plumbing is another, and it changes the blocking decision from a suffix match to a rule-set match that has to stay fast on every request.

**Session ad blocker (built).** Each session carries `blocker: {enabled, level}` in its session document (`standard` by default). `src/rules.js` holds the rules: 45 ad/tracking domains and 13 cosmetic selectors at `standard`, plus 23 annoyance/anti-adblock/social domains and 12 more cosmetic selectors at `aggressive` — `aggressive` is `standard` plus more, never a different set. The rules for both levels are baked into the session's service worker at serve time, and the worker refuses a matching proxied URL before `uv.fetch` runs, so a blocked request never reaches Wisp and the browser gets a 204 (or a 403 "blocked by xsafe" page for a navigation). The session's own state comes from `GET/POST <base>/<session>/_blocker`; blocked counts are batched to `_blocked` and shown in the toolbar. Cosmetic rules are applied by the launcher as one injected `<style>` in the proxied document, re-applied on every frame load and on a level change.

The toolbar lives in the launch page, never inside the proxied document, so a broken frame cannot remove it: the shield toggles the blocker, the two level buttons carry their rule counts (and a tooltip explaining the difference), the counter shows requests blocked this session, and a chevron hides the bar. `Alt+Shift+X` toggles the bar from anywhere in the session, and a fixed `xsafe` pill restores it, which is the path that matters when the frame rendered nothing.

This is not EasyList: the syntax is ours, one domain or one selector per rule, no exceptions, no `$` options, no procedural cosmetic filters, no automatic list updates. §8.5 tracks the engine.

**Destination blocklist (built).** `<data>/blocklist.txt`, one domain per line, subdomains included, hosts-file lines accepted. It is loaded into Wisp's `hostname_blacklist` alongside the private-range rules, so a listed host is refused at CONNECT — before DNS or TCP — and the browser sees a failed request rather than a filtered response. The file is re-stat'ed on each connection, so an edit takes effect without a restart; a starter list of 18 ad/tracking domains is written on first boot. `GET /internal/blocklist-status` on a worker reports the file, the domain count and a sample; the worker logs `blocklist_loaded` with the count. The list is not a content filter: it blocks destinations, not page elements that a first-party host serves.

### 8.6 Dashboard depth

Per-session timeline, per-host latency, error rates by status class, session comparison, config health history, and a leak-test runner that records results per config over time.

## 9. Quality gates

- `npm test` — unit and integration tests, no network required.
- `npm run test:e2e` — real Chrome: registers the worker, proxies a page, asserts rendered text, asserts stats moved, asserts a second browser with the same hash reaches the same session.
- Manual gate before any release: egress IP check and DNS leak test on the target config, plus one JS-heavy site (search engine) and one plain site.
- Every change lands as a branch plus a pull request. `main` stays deployable.

## 10. Risks

| Risk | Impact | Mitigation |
| --- | --- | --- |
| Fingerprinting sites reject the proxy | product looks broken on some sites | document the class-wide ceiling, test list in §9, per-site notes in the dashboard |
| Name resolution outside the tunnel (Docker's `127.0.0.11` answered from the host) | hostnames leak to the local network and the ISP; locally filtered sites look broken | resolvers rewritten inside the tunnel, worker fails closed if the Docker resolver remains, and the provisioner verifies and reports it per config (§6.2) |
| Provider configs that pin a routing table (Proton `Table = 51820`) egress from the host while looking healthy | silent leak, wrong exit IP | normalised before mount, and every config is verified from inside its namespace against the host IP (§6.1) |
| Wisp is raw TCP | abuse, SSRF-ish reach | §8.5 before public exposure |
| Cookie/storage gap until §8.1–8.2 | session not portable across browsers | stated plainly in the UI until closed |
| One app per config | memory cost | §8.4 |
| `epoxy-transport` 2.1.28 bundles `epoxy-tls` 2.1.18-1, which trusts the compromised eMudhra intermediate CAs (Oct 2026) | traffic to a mis-issued certificate would be accepted | pinned with an npm override to `epoxy-tls >= 2.1.20-1`; upgrade path is `epoxy-transport >= 3.0.2` and is tracked here |
| Upstream packages are young | breakage on upgrade | pinned versions, and the transport is isolated in `src/wisp.js` so a swap is one file. `wisp-server-node` was already replaced by `@mercuryworkshop/wisp-js` for this reason. |
