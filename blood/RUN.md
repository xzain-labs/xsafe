# xsafe (Blood build) — standalone spike

A single Blood binary that proxies a website through its own Wisp server, with the
Ultraviolet browser client served from the `engine/` directory next to it.
No Node, no npm, no JavaScript at runtime.

The binary is not in the repository: the one built so far is x86-64 and the target
machine is arm64, so it cannot run there. Build it from `src/` on the machine that
will run it; see `BUILD.md`.

## Run it

```sh
cd blood
./xsafe-blood
```

It prints:

```
xsafe (blood): http on 127.0.0.1:8791, wisp on ws://127.0.0.1:8792/, engine at ./engine
```

Both listeners are loopback-only. The engine path is resolved relative to the
binary; set `XSAFE_ENGINE=/path/to/engine` to override.

## Open a page

```sh
curl -s http://127.0.0.1:8791/api/sessions/create
# {"session":{"hash":"0123456789ab","config":"direct"}}
```

Then open in a browser:

```
http://127.0.0.1:8791/direct/<hash>/wikipedia.org
http://127.0.0.1:8791/direct/<hash>/www.youtube.com/watch?v=PY6Ia21IgxA
```

The session hash is the credential and lives in memory, so a restart needs a new one.
Deep links work: everything after `/<config>/<session>/` is the target site.

## Endpoints

- `GET /health` → `{"ok":true,"role":"xsafe-blood","sessions":N}`
- `GET /api/sessions` → all sessions with request and byte counts
- `GET /api/sessions/create` → new session
- `GET /direct/<session>` → launcher (address bar, blocker toolbar, iframe)
- `GET /direct/<session>/uv|epoxy|baremux|app/*` → the browser engine
- `ws://127.0.0.1:8792/` → Wisp (speaks v1 and v2; the browser client uses v1)

## What it does not have yet

- No WireGuard code: like the Node build, the egress is the network namespace the
  process runs in (`direct` here = the host's own network). One config, one session,
  one site is the slice; multi-config routing is not built.
- Sessions are in memory only (no `data/` directory yet).
- No ad blocker backend (`_blocker` endpoints), so the toolbar shows its defaults.
- Server-side cookie jar is not implemented.
