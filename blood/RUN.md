# xsafe (Blood) — linux-arm64

Single static binary. No Node, no glibc, no toolchain, no install step.

## 1. Plain local run

```sh
tar xzf xsafe-blood-linux-arm64.tar.gz
cd xsafe-arm64
./xsafe-blood
# xsafe (blood): http on 127.0.0.1:8791, wisp on ws://127.0.0.1:8792/, engine at ./engine
```

Open http://127.0.0.1:8791/ — it creates a session on the first visit (reuses it
after that) and redirects to the launcher, where you type a site and browse.

`engine/` must stay next to the binary, or set `XSAFE_ENGINE=/path/to/engine`.

## 2. Configuration

| variable | default | meaning |
| --- | --- | --- |
| `XSAFE_BIND` | `127.0.0.1` | IPv4 address both listeners bind |
| `XSAFE_HTTP_PORT` | `8791` | launcher + API port |
| `XSAFE_WISP_PORT` | `8792` | wisp proxy port |
| `XSAFE_ENGINE` | `./engine` | where the browser assets live |

Blank or unparseable values fall back to the defaults, so nothing changes unless
you set them.

> The committed `blood/xsafe-blood-linux-arm64` was built before these variables
> existed: it always binds 127.0.0.1 on 8791/8792 and ignores `XSAFE_BIND`,
> `XSAFE_HTTP_PORT` and `XSAFE_WISP_PORT`. Build from source (`BUILD.md`) if you
> need to bind another address or port, which section 3 below requires.

## 3. Running inside the WireGuard egress namespace

The binary has to run *inside* the egress container's network namespace so its
outbound connections leave through the tunnel. Bind it to all interfaces there
and reach it from the host through the container's IP:

```sh
# find the egress container
docker ps --format '{{.Names}}'

# its PID and its address on the docker network
PID=$(docker inspect -f '{{.State.Pid}}' xsafe-egress-wg-us-free-54)
IP=$(docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' xsafe-egress-wg-us-free-54)
echo "$IP"          # e.g. 172.20.0.7

# start the binary inside that namespace
sudo nsenter -t "$PID" -n \
  env XSAFE_BIND=0.0.0.0 XSAFE_HTTP_PORT=8791 XSAFE_WISP_PORT=8792 \
  /path/to/xsafe-arm64/xsafe-blood
```

Then from the host open `http://<IP>:8791/` and browse as usual. The launcher
takes the target site; the proxy resolves and connects from inside the namespace,
so its traffic uses the tunnel.

`engine/` is read relative to the binary (or `XSAFE_ENGINE`), not the namespace,
so nothing else needs to be inside the container.

### Check the exit IP through the proxy

In the session, load:

```
http://<IP>:8791/direct/<hash>/ipinfo.io/json
```

and compare `ip` with what the host sees on its own (`curl -s https://ipinfo.io/json`
outside the tunnel). Through the proxy it must be the tunnel's address, not the
host's. If they match, the traffic is not going through the tunnel — check that
the binary is really running inside the namespace (`nsenter ... ip route` should
show the wg interface as the default route).

## 4. API

```sh
curl -s http://127.0.0.1:8791/health
curl -s http://127.0.0.1:8791/api/sessions
curl -s http://127.0.0.1:8791/api/sessions/create     # {"session":{"hash":"...","config":"direct"}}
```

## 5. Build provenance

- blood 0.0.28 (#de7e0ab5, store vintage #b6a0044a)
- cross-compiled from x86-64 with clang 18 + lld, `--target aarch64-unknown-linux-gnu`,
  musl aarch64 sysroot, `-static`
- verified: ELF 64-bit LSB executable, ARM aarch64, statically linked, no interpreter, stripped
