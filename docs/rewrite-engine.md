# Server-side rewriting engine

This is a second proxy path beside the Ultraviolet one. It does not replace it:
`/rw/...` is served by our own engine, everything else behaves exactly as it did.

## Why

Ultraviolet rewrites inside the browser with a service worker. That carries
simple pages, but a heavy app sees the proxy's origin as its own and refuses:
every video player checks `document.location`, `document.domain` and its own
media URLs, and a service-worker rewrite cannot make those answers true.

CroxyProxy carries YouTube because it rewrites on the server and routes media
through itself. This is that design, written here.

## URL space

```
/<config>/<session>/rw/<scheme>/<host>/<path>?<query>
```

The scheme and host are path segments, so a page's own relative links need no
rewriting at all: `b.css` in `/rw/https/example.com/a/page.html` resolves to
`/rw/https/example.com/a/b.css`, which is where the real `b.css` lives. Only
root-relative, protocol-relative and absolute references are rewritten.

## What each layer does

| File | Job |
| --- | --- |
| `src/rw/url.js` | URL to path and back; which references need rewriting |
| `src/rw/html.js` | HTML: attributes, `srcset`, `style`, inline `<style>`/`<script>`, `meta refresh`, `srcdoc`, `<base>`; drops `integrity`/`crossorigin`; injects the shim first in `<head>` |
| `src/rw/css.js` | `url(...)` and `@import`, comment and string aware |
| `src/rw/js.js` | acorn tokens: URL string literals, template literals, `document.domain`, `location.host|hostname|port|protocol|origin`, `document.cookie`, `location.href` and friends |
| `public/rw/shim.js` | In-page half: `fetch`, XHR, WebSocket, EventSource, Worker, `sendBeacon`, `window.open`, `history`, element `src`/`href`/`action` setters, `document.cookie` against the server jar, `location` proxy |
| `src/rw/proxy.js` | Upstream request, cookies from the session jar, header filtering, streaming, Range, decompression, rewriting |
| `src/rw/ws.js` | WebSocket handshake and byte pipe |
| `src/rw/routes.js` | Where it mounts in a worker |

Nothing in the browser rewrites requests: there is no service worker on this
path, and the shim only maps URLs a script computes onto the same space.

## Headers

Dropped from upstream: `content-security-policy*`, `x-frame-options`,
`cross-origin-opener-policy`, `cross-origin-embedder-policy`,
`cross-origin-resource-policy`, `strict-transport-security`,
`permissions-policy`, `report-to`, `nel`, `alt-svc`, `clear-site-data`,
`set-cookie` (stored in the session jar instead). Kept: `content-type`,
`content-encoding`, `content-length`, `cache-control`, `etag`, and anything else
that does not describe a policy over our origin.

Media is streamed: the client's `Range` goes upstream unchanged, and the `206`,
`Content-Range` and `Accept-Ranges` come back unchanged. Bodies are never
buffered on that path.

## Verification

`npm run test:rw` (unit) and `node tests/rw/e2e.mjs` (46 checks: real worker,
real origin, real Chrome, video playback, WebSocket echo, Range).

`node tests/rw/live.mjs <urls...>` loads real sites in Chrome and reports the
title, what rendered, and every failed request, with a screenshot each.

Verified on 30 Dec 2026 in Chrome 159:

- `https://example.com/` — title "Example Domain", 917 characters, 0 failed requests.
- `https://en.wikipedia.org/wiki/Proxy_server` — title "Proxy server - Wikipedia",
  37,096 characters, 2,478 elements, 7 of 11 images (the rest lazy), 0 failed requests.
- `https://news.ycombinator.com/` — title "Hacker News", 3,997 characters, 0 failures.
- `https://developer.mozilla.org/…/Elements/video` — renders; a few console
  errors remain (hydration mismatch, some 404s).
- `https://www.youtube.com/watch?v=jNQXAC9IVRw` — the watch page renders
  (thumbnails, sidebar, metadata, 1 `<video>` element) and the player shows
  YouTube's own "Sign in to confirm you're not a bot" gate from this datacenter
  IP. The player config and the `googlevideo` media path are not done yet.
- `https://www.youtube.com/embed/jNQXAC9IVRw` — the embed page loads, `ytcfg`
  fills in and the player element exists, but the player refuses with
  "Video player configuration error 153". The player's own error map
  (`base.js`) names 153 `embedder.identity.missing.referrer` and 152
  `embedder.identity.denied`: it wants the embedder's identity and does not
  accept ours. Sending `https://www.youtube.com/` as the referrer moves it to
  152, so the check is live and it rejects the identity rather than ignoring
  it. The decisive test is the deployed https origin, not `http://127.0.0.1`.

## Known gaps

- YouTube player: player config (`ytInitialPlayerResponse`) is not touched, and
  `googlevideo` media URLs are not special-cased. Next.
- Pages that use `SharedArrayBuffer`, `blob:` workers, or `import()` with a
  runtime-computed URL are not covered by the shim.
- Very large documents with no `Content-Length` over 16 MB are refused rather
  than streamed through the rewriter.
