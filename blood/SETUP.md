# Blood spike environment (Ubuntu 22.04, no root)

Pinned compiler: **blood 0.0.28** (`blood 0.0.28 (#de7e0ab5, store vintage #b6a0044a)`),
prebuilt tarball `blood-0.0.28-linux-x86_64.tar.gz` from the GitHub release. Extracted to
`/workspace/bloodbin` (binary `blood`, `blood-dev`, `share/`).

Clang 16+ is required by `blood build`. No root, no clang in the image, so:

```sh
curl -sSL -o /tmp/clang.tar.xz https://github.com/llvm/llvm-project/releases/download/llvmorg-18.1.8/clang+llvm-18.1.8-x86_64-linux-gnu-ubuntu-18.04.tar.xz
mkdir -p /tmp/llvm && tar xf /tmp/clang.tar.xz -C /tmp/llvm --strip-components=1
# clang-18 from that tarball needs libtinfo.so.5 (jammy ships .so.6)
curl -sSL -o /tmp/lt5.deb http://archive.ubuntu.com/ubuntu/pool/universe/n/ncurses/libtinfo5_6.3-2_amd64.deb
dpkg-deb -x /tmp/lt5.deb /tmp/llvm-sysroot
export LD_LIBRARY_PATH=/tmp/llvm-sysroot/lib/x86_64-linux-gnu
export PATH=/workspace/bloodbin:/tmp/llvm/bin:$PATH
export BLOOD_CC=/tmp/llvm/bin/clang
```

`/tmp/llvm` is scratch: after an environment rebuild, rerun the two curls above.
The Blood compiler itself (`/workspace/bloodbin`) and the `std-store` survive in /workspace.

CPU here: Xeon 6975P-C, avx2 + avx512f (meets the Haswell/Zen floor).

## Projects

- `/workspace/xsafe` — the Node build, cloned from `xzain-labs/xsafe` (public), `npm install` done.
- `/workspace/xsafe-blood` — the standalone Blood port. `blood check` passes; `blood build -o dist/xsafe-blood`.
- `/workspace/blooddocs` — SKILL.md, language/packages/traps references, http README, llm-gateway example source.
- Run: `cd /workspace/xsafe-blood && blood run` (listens on 8791; 8080 is taken by another service on this host).

## pkg/http manifest (works)

```blood
Package {
    name: "xsafe"
    entry: "xsafe.main"
    src: "src"
    deps: [
        Dep { name: "http", source: .Blood, caps: [.Clock, .Fs, .Net, .Process, .Random, .Scheduler] }
        Dep { name: "tls", source: .Blood, caps: [.Fs] }
    ]
    grants: [
        Grant { via: ["http", "schedule"], source: .Blood, caps: [.Clock] }
        Grant { via: ["http", "tls.io"], source: .Blood, caps: [.Fs, .Net] }
    ]
}
```
A `Grant { via: ["http","tls"] }` is refused: the direct dep's authority stays on its Dep edge.

## Spike state (last update: 30 Dec 2026, 19:20 EET)

Working, verified:
- `dist/xsafe-blood` builds from `xsafe-blood/` in ~10s, 780 KB, no Node at runtime.
- HTTP listener 127.0.0.1:8791: `/health`, `/api/sessions`, `/api/sessions/create`,
  `/<config>/<session>` launcher, `/<config>/<session>/uv|epoxy|baremux|app/*` static,
  generated `uv/uv.config.js`, `Service-Worker-Allowed` on `uv/sw.js`, deep links.
- Wisp listener 127.0.0.1:8792: RFC 6455 handshake (`websocket_accept_key`, verified against
  the RFC test vector), `Sec-WebSocket-Protocol: wisp-v2` echo, wisp v2 INFO + CONTINUE(stream 0)
  on accept, CONNECT (DNS + dial), DATA both ways, CLOSE both ways, frame reassembly for
  fragmented messages, WouldBlock handled, per-slot tx queues that own their bytes.
- Proof: a wisp client gets `HTTP/1.1 200 OK` + 888 bytes + `<title>Example Domain</title>`
  from example.com through the proxy in 79 ms.
- 5 protocol unit tests pass; `blood check` clean.

Not working:
- The real browser client (bare-mux + epoxy from the UV launcher) connects to 8792, receives
  INFO + CONTINUE, and then sends nothing. A plain WebSocket client from the same Chrome does
  send frames to the same listener, so the gap is epoxy's expectations, not framing.
  Next step: run the reference wisp server (Node build, `npm run dev` on port 8180) and point
  the Blood launcher's `boot.wisp` at it; that splits launcher-vs-server in one run.
  The dev script exited immediately in this environment - check its child processes first.
- No benchmark yet, no screenshot of a rendered page.

Notes for whoever continues:
- In Blood, handing an affine value (`Bytes`, `Fd`, ...) to a by-value parameter MOVES it and
  the compiler accepts it; that silently empties the source. Index into the Vec instead.
- `accept_nonblocking` switches the accepted socket, not the listener: set the listener
  non-blocking yourself or the poll loop stalls after the first accept.
- The wisp v2 client is not "connected" until the server sends CONTINUE for stream 0.
- `blood check` does not run `routes()`; a bad route pattern only fails at startup.
