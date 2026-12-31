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

## Middleware order

The engine's last-resort route (`originFallback`) lives inside the app that
serves a session, never at router level. Mounted in the router it runs before
the hand-off to that app, so it sees a request that is already a proxied path
and prefixes it again — every stylesheet then redirects until the browser gives
up, and the page renders unstyled with no visible error. That is what
`tests/rw/router.mjs` exists to catch.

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
- `https://developer.mozilla.org/…/Elements/video` — renders, 23k characters.
  Request-level failures went from 13 to 1 (a 403 from `mdnplay.dev`, an
  external service refusing us). What fixed them: no trailing slash on a bare
  origin in an encoded URL (code that concatenates `host + "/path"` was getting
  `//`), a last-resort route that redirects a path requested from our origin
  onto the session's proxy path using the referrer, and rewriting web app
  manifests. Still open: MDN's lit hydration logs "Hydration value mismatch"
  about eight times. It is the `document.cookie` shim: skipping it removes all
  of them (`XSAFE_SHIM_SKIP=cookie`), yet the value it returns is the same empty
  string the native accessor returns, so the mechanism is not the value. The
  reader is MDN's `MDNLanguageSwitcher.firstUpdated`. Next run's job.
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

## The media flag

`XSAFE_RW_MEDIA=1` (off by default) marks the media hosts — `googlevideo.com`,
`ytimg.com`, `ggpht.com`, `googleusercontent.com`, `youtube-nocookie.com`, plus
anything in `XSAFE_RW_MEDIA_EXTRA_HOSTS` (comma-separated regexes, for tests).
For those hosts the engine never rewrites a body, whatever the content type
says, and passes `accept-ranges`, `content-range`, `content-length`,
`content-type`, `content-encoding`, `etag`, `last-modified` and `cache-control`
through exactly as they came. The signed query string is never touched, and the
redirect chain keeps it.

`node tests/rw/media.mjs` proves the flag against a stand-in origin that serves
a real ranged MP4 over a signed-looking query string: 18 checks, including
byte-for-byte query preservation, 206 with an exact `Content-Range`, an
open-ended range, a HEAD, a redirect that keeps the signature, and an HTML
response from a media host arriving unrewritten.

A real CDN check, with the flag on: a Wikimedia `video/webm` (96,645,673 bytes)
through the engine with `Range: bytes=0-65535` returned 206,
`content-range: bytes 0-65535/96645673`, 65,536 bytes, byte-identical to the
same range fetched directly. Media hosts are asked for `identity` bytes, so a
range and its content-length describe the media rather than a gzip stream.

The flag is prepared, not proven on YouTube. A real player needs an https
origin on a real domain; that test has not been run.

## Staying on our origin

A proxied document that navigates the top frame to an absolute URL is no longer
proxied: the real site loads, and anything it does says nothing about the engine.
`tests/rw/escape.mjs` loads thirteen pages, each trying one way out, and requires
the top document's URL to still be ours afterwards: absolute anchor, `target=_top`,
`setAttribute`, `innerHTML`, meta refresh, form action, `window.open(…, '_self')`,
`location.assign`, `location.replace`, `location.href`, `history.pushState`,
`window.location.href`, and a bare `location =` assignment. All thirteen stay.

The URL surfaces have to agree with each other, and that is not obvious: the
document's real URL is ours, while `location.hostname`, `location.pathname` and
`document.domain` report the site's. A page that compares two *full* URLs —
`location.href` against `top.location.href`, or against `document.URL` — decides
it is somewhere it should not be and navigates the top frame to its canonical
absolute URL. So every full-URL surface reports the document's real URL
(`location.href`, `document.URL`, `document.documentURI`, `String(location)`),
and every component surface reports the site's. Writes still go through the
shim, so `location.href = …` is proxied. `tests/rw/escape.mjs` has a page that
navigates away the moment any of those disagree, and one that navigates to its
`<link rel=canonical>` when it differs.

What makes that hold:

- the server rewrites every URL attribute, so anchors and forms are ours before
  any script runs;
- `document.URL` and `document.documentURI` report the site's URL, like
  `location.href` does, so a page that compares them does not decide it is
  somewhere else and navigate to the canonical absolute URL;
- a capture-phase click guard catches an anchor however its href was made,
  including `setAttribute` and `innerHTML`, which never pass through the property
  setters.

A page can also set `integrity` on a script or a link after parsing; the shim
watches for that and drops it, because a digest over the site's bytes can never
match what we serve.

Still open, and not closable from inside a page: a script that builds an absolute
URL at runtime (concatenation, not a literal we can see) and hands it to a
location setter. `location` is unforgeable, so no page script can intercept that
write. The escape harness is the thing that catches it if it ever fires.

## Observing a real page

`node tests/rw/youtube-escape.mjs --url <url> --seconds N` loads any URL through
the router in Chrome, samples the top document every three seconds, and records
every main-frame navigation with the CDP initiator stack, so a page that leaves
names the script that navigated. By default it starts its own router with the
`direct` config on a free port and creates its own session; with
`--base http://host:port --session <hash>` it uses a stack that is already
running instead. `--chrome /path` picks the browser; it is otherwise looked for
in the usual places.

Run against `https://www.youtube.com/watch?v=jNQXAC9IVRw` from this machine
(31 Dec 2026): the document stayed ours for the whole 22 s, the only navigation
was YouTube's own 302 to `google.com/sorry/index` — a bot check — and that
redirect stayed inside our path. The watch page never booted (40 elements, no
player), so nothing here says anything about the player. The embed page
(`/embed/jNQXAC9IVRw`) stayed ours for 16 s with the player element present and
no media attached, YouTube answering 403 to its own endpoints.

## Known gaps

- YouTube player: player config (`ytInitialPlayerResponse`) is not touched, and
  `googlevideo` media URLs are not special-cased. Next.
- Pages that use `SharedArrayBuffer`, `blob:` workers, or `import()` with a
  runtime-computed URL are not covered by the shim.
- MDN's lit hydration logs "Hydration value mismatch" about eight times. Parked
  deliberately: it is one component (`MDNLanguageSwitcher.firstUpdated`) reading
  a cookie through `document.cookie`. Skipping the cookie shim removes every
  mismatch (`XSAFE_SHIM_SKIP=cookie`), but the value it returns is the same
  empty string the native accessor returns, and installing the property only
  when the jar has a cookie to show changed nothing. Workaround documented; not
  fixed.
- Very large documents with no `Content-Length` over 16 MB are refused rather
  than streamed through the rewriter.
