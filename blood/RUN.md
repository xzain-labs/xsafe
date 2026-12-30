# xsafe (Blood) — linux-arm64

A single static binary that proxies a website through its own Wisp server, with the
Ultraviolet browser client served from the `engine/` directory next to it. No Node,
no npm, no JavaScript at runtime, no glibc dependency (musl, statically linked).

**This directory has the arm64 build.** `blood/xsafe-blood-linux-arm64` is the binary
to run on ayat (Ampere arm64). Building from source is the alternative, not the
requirement; see `BUILD.md`.

## Run

```sh
cd blood
./xsafe-blood-linux-arm64
# xsafe (blood): http on 127.0.0.1:8791, wisp on ws://127.0.0.1:8792/, engine at ./engine
```

Then, in another shell:

```sh
curl -s http://127.0.0.1:8791/api/sessions/create     # -> {"session":{"hash":"...","config":"direct"}}
# open http://127.0.0.1:8791/direct/<hash>/wikipedia.org in a browser
```

`engine/` must stay next to the binary (or set `XSAFE_ENGINE=/path/to/engine`).

Both listeners bind 127.0.0.1 only. The ports are compiled in: `src/main.blood`
(http 8791) and `src/wisp.blood` (wisp 8792). To expose it beyond loopback you need a
build with those two numbers changed, or a local forwarder.

Sessions live in memory, so a restart needs a new session hash. Deep links work:
everything after `/<config>/<session>/` is the target site.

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

## Build provenance

- blood 0.0.28 (#de7e0ab5, store vintage #b6a0044a)
- cross-compiled from x86-64 Linux with clang 18 + lld, `--target aarch64-unknown-linux-gnu`,
  musl aarch64 sysroot (aarch64-linux-musl-cross), `-static`
- `blood build --target aarch64-unknown-linux-gnu -o xsafe-blood`
- verified: ELF 64-bit LSB, ARM aarch64, statically linked, no interpreter, stripped

`blood/xsafe-blood-linux-arm64` sha256
`4e4211dbce7874451adcd839196783356247662bb9c83fb8d9fd75aa14dc7808`, 1,095,296 bytes.
The build was checked by running it under qemu-aarch64; it has not been run on the
target machine yet.
