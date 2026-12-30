# xsafe (Blood): the arm64 binary, and building from source

## Run the binary that is already here

`blood/xsafe-blood-linux-arm64` is a static aarch64 build. On ayat (Ampere arm64):

```sh
cd blood
./xsafe-blood-linux-arm64
# xsafe (blood): http on 127.0.0.1:8791, wisp on ws://127.0.0.1:8792/, engine at ./engine
```

It is ELF 64-bit LSB, ARM aarch64, statically linked, stripped, 1,095,296 bytes,
sha256 `4e4211dbce7874451adcd839196783356247662bb9c83fb8d9fd75aa14dc7808`. `engine/` is
committed next to it. Nothing needs to be installed to run it.

The build was produced by cross-compiling from x86-64 with clang 18 + lld and an
aarch64 musl sysroot, and checked by running it under qemu-aarch64. It has not been
run on the target machine yet, so the first real test is Zain's.

If you add another binary to this repository, set its mode in the index explicitly:

```sh
git update-index --chmod=+x blood/<name>
```

Some checkouts have `core.fileMode` off, and then `git add` records 644 for a file
that is 755 on disk. That is how the first binary here arrived without its exec bit.

The rest of this file is how to build it yourself, which is the alternative path,
not a requirement. A binary built for the wrong architecture fails with
`Exec format error` — that is why the earlier x86-64 build was removed, and why
every binary here carries its architecture in the filename.

Pinned compiler: **blood 0.0.28**. Blood is pre-alpha and has no back-compatibility
before 1.0, so a different version will not build this source.

## What was verified, and where

| Step | Where it was run | Result |
| --- | --- | --- |
| `blood --version` on 0.0.28 | x86-64, Ubuntu 22.04 | `blood 0.0.28 (#de7e0ab5, store vintage #b6a0044a)` |
| `blood pkg fetch` | x86-64 | `pkg: 5 verified dependencies` |
| `blood check` | x86-64 | `ok: check` |
| `blood test --engine vm` | x86-64 | `ok listed=0 picked=5 executed=5 passed=5 failed=0` |
| `blood build -o xsafe-blood` | x86-64 | `ok: built xsafe.main -> xsafe-blood`, 13 s, 1,109,824 bytes |
| running the built binary | x86-64 | `/health` 200, launcher 200, engine assets 200, per-session `uv.config.js` generated |
| the same steps on **arm64** | not run | the committed arm64 binary was cross-compiled and checked under qemu; the native arm64 build below is unverified |

Nothing in this file was written from memory: every command below either ran here
(the x86-64 column) or comes from the pinned release's own assets.

## 1. Install the compiler

**arm64 (the target box):**

```sh
curl -fsSL -o blood.tar.gz https://github.com/anomalyco/blood/releases/download/v0.0.28/blood-0.0.28-linux-arm64.tar.gz
echo "657610f36a2c0b04148a651f2f1308f58ef304e11f2991a4b7e0ad2207db1bce  blood.tar.gz" | sha256sum -c -
mkdir -p ~/bloodbin && tar xzf blood.tar.gz -C ~/bloodbin
export PATH="$HOME/bloodbin:$PATH"
blood --version     # must print blood 0.0.28
```

The tarball unpacks `blood`, `blood-dev`, `share/`, `LICENSE`, `README.md` and
`THIRD-PARTY-NOTICES.md` straight into the directory, so `~/bloodbin` must be the
extraction root, not a parent of it.

**x86-64** is the same URL with `x86_64` instead of `arm64`
(sha256 `6722f48ec0407017595c0539682077132385607710f1657e3766884a6483365b`).

## 2. Install Clang 16 or newer

`blood build` shells out to Clang. Without it the build stops with
`[lower] rejected emit: could not start clang`.

**With root (simplest):**

```sh
sudo apt-get update && sudo apt-get install -y clang-18 lld-18
export BLOOD_CC=/usr/bin/clang-18
```

`clang-18` is in Ubuntu 24.04 and later. On 22.04, add the LLVM apt repository
(https://apt.llvm.org) or use the tarball below.

**Without root**, use the LLVM release tarball:

```sh
# arm64:
curl -fsSL -o /tmp/clang.tar.xz https://github.com/llvm/llvm-project/releases/download/llvmorg-18.1.8/clang+llvm-18.1.8-aarch64-linux-gnu.tar.xz
# x86-64 (Ubuntu 18.04 build, runs fine on 22.04):
#   clang+llvm-18.1.8-x86_64-linux-gnu-ubuntu-18.04.tar.xz  (same release URL)
mkdir -p /tmp/llvm && tar xf /tmp/clang.tar.xz -C /tmp/llvm --strip-components=1
export PATH="$HOME/bloodbin:/tmp/llvm/bin:$PATH"
export BLOOD_CC=/tmp/llvm/bin/clang
```

On x86-64 the Ubuntu 18.04 tarball needs `libtinfo.so.5`, which Ubuntu 22.04 does
not ship. This is the workaround that worked here:

```sh
curl -fsSL -o /tmp/lt5.deb http://archive.ubuntu.com/ubuntu/pool/universe/n/ncurses/libtinfo5_6.3-2_amd64.deb
mkdir -p /tmp/llvm-sysroot && dpkg-deb -x /tmp/lt5.deb /tmp/llvm-sysroot
export LD_LIBRARY_PATH=/tmp/llvm-sysroot/lib/x86_64-linux-gnu
```

## 3. Build

```sh
cd blood
blood pkg fetch                    # 5 verified dependencies, from the Blood store
blood check                        # typecheck; ~6 s cold
blood test --engine vm             # the wisp unit tests, no Clang needed: 5 pass
blood build -o xsafe-blood         # ~13 s, about 1.1 MB
```

On arm64, if the build complains about dotprod instructions:

```sh
export BLOOD_CPU=generic
```

## 4. The `engine/` directory is already here

`blood/engine/` is committed: the ultraviolet, epoxy and bare-mux browser assets
plus the launcher. The binary serves it from the directory next to itself, or from
`XSAFE_ENGINE=/path/to/engine`.

You do **not** need to recreate it from the Node build's `node_modules`. If you ever
do, the launcher in `engine/app/launch.js` carries one local change, already applied
here, on line 24:

```js
const wispUrl = boot.wisp || `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}${base}/${session}/wisp/`;
```

The Blood build serves Wisp on its own port (8792) rather than under the session
path, so the launcher takes the URL from the page bootstrap when it is given one.

## 5. Run it

```sh
cd blood
./xsafe-blood
# xsafe (blood): http on 127.0.0.1:8791, wisp on ws://127.0.0.1:8792/, engine at ./engine
```

```sh
curl -s http://127.0.0.1:8791/api/sessions/create
# {"session":{"hash":"...","config":"direct"}}
# open http://127.0.0.1:8791/direct/<hash>/wikipedia.org
```

Both listeners are loopback-only and the ports are literal in the source:
`8791` in `src/main.blood`, `8792` in `src/wisp.blood`. Change them there to move
them; nothing reads an environment variable for either.

## 6. Two traps in the language, from building this

- `blood check` typechecks but does not run `routes()`, so a bad route pattern
  passes the check and only fails when the server starts. Start it once after a
  route change.
- Passing an affine value (`Bytes`, `Fd`) to a by-value parameter moves it and the
  compiler stays quiet, so the value is gone at the call site afterwards. Take it by
  reference or return it.

## 7. Source map

- `src/main.blood` — HTTP server on `pkg/http`: sessions, launcher, static engine
  assets, generated `uv/uv.config.js`, `Service-Worker-Allowed` on `uv/sw.js`, and
  the `main` that starts the Wisp listener in a `fork` inside a `scope`.
- `src/wisp.blood` — the Wisp proxy: RFC 6455 handshake (also speaks `wisp-v2`), one
  poll loop owning the listener and every socket, CONNECT/DATA/CONTINUE/CLOSE,
  frame reassembly, and the unit tests.
- `package.blood` / `package.lock` — deps (`http`, `tls`) with caps and grants, and
  the pinned commits and hashes.
- `SETUP.md` — the environment notes from the machine where this was first built,
  kept as delivered.
