import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { WebSocketServer } from 'ws';

/**
 * A test origin: a small site with exactly the shapes a rewriting proxy has to
 * carry — root-relative and absolute references, an inline stylesheet, a
 * script that computes URLs at runtime, a JSON endpoint, a cookie, a video for
 * Range requests and a WebSocket.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const fixtures = path.join(here, 'fixtures');

const PNG = fs.readFileSync(path.join(fixtures, 'dot.png'));
const MP4 = fs.readFileSync(path.join(fixtures, 'sample.mp4'));

const PAGE = `<!doctype html>
<html><head>
<title>rw test origin</title>
<link rel="stylesheet" href="/style.css">
<link rel="stylesheet" href="/theme.css" integrity="sha384-not-a-real-hash" crossorigin="anonymous">
<style>.inline { background: url(/img/dot.png); }</style>
</head>
<body>
<h1 id="heading">rw test origin</h1>
<img id="dot" src="/img/dot.png" alt="dot">
<img id="absolute" src="{{ORIGIN}}/img/dot.png" alt="absolute">
<a id="root" href="/page2.html">page 2</a>
<a id="absolute-link" href="{{ORIGIN}}/page2.html">page 2 absolute</a>
<a id="protocol" href="//{{HOST}}/page2.html">protocol relative</a>
<div id="styled" style="background: url('/img/dot.png')">styled</div>
<video id="video" src="/media/sample.mp4" controls muted></video>
<p id="js-out">waiting</p>
<p id="fetch-out">waiting</p>
<p id="ws-out">waiting</p>
<p id="domain-out">waiting</p>
<script src="/app.js"></script>
</body></html>`;

const APP_JS = `document.getElementById('domain-out').textContent = document.domain + '|' + location.host;
fetch('/api/data.json')
  .then(function (r) { return r.json(); })
  .then(function (body) { document.getElementById('fetch-out').textContent = 'fetch:' + body.value; })
  .catch(function (e) { document.getElementById('fetch-out').textContent = 'fetch-failed:' + e.message; });
var absolute = "{{ORIGIN}}/api/data.json";
fetch(absolute)
  .then(function (r) { return r.json(); })
  .then(function (body) { document.getElementById('js-out').textContent = 'absolute:' + body.value; })
  .catch(function (e) { document.getElementById('js-out').textContent = 'absolute-failed:' + e.message; });
try {
  var socket = new WebSocket('ws://{{HOST}}/ws');
  socket.onopen = function () { socket.send('hello'); };
  socket.onmessage = function (event) {
    document.getElementById('ws-out').textContent = 'ws:' + event.data;
  };
  socket.onerror = function () { document.getElementById('ws-out').textContent = 'ws-error'; };
} catch (e) {
  document.getElementById('ws-out').textContent = 'ws-threw:' + e.message;
}
`;

const CSS = `.body { color: #111; }
.root { background: url(/img/dot.png); }
.relative { background: url(../img/dot.png); }
.absolute { background: url({{ORIGIN}}/img/dot.png); }
@import "/imported.css";
`;

let lastQuery = '';
let mediaHits = 0;

export async function startOrigin() {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://origin.test');
    const origin = `http://${req.headers.host}`;
    const send = (status, headers, body) => {
      res.writeHead(status, headers);
      res.end(body);
    };

    if (url.pathname === '/' || url.pathname === '/index.html') {
      const html = PAGE.replaceAll('{{ORIGIN}}', origin).replaceAll('{{HOST}}', req.headers.host);
      return send(200, { 'content-type': 'text/html; charset=utf-8' }, html);
    }
    if (url.pathname === '/page2.html') {
      return send(200, { 'content-type': 'text/html; charset=utf-8' }, '<!doctype html><title>page two</title><h1>page two</h1>');
    }
    if (url.pathname === '/style.css') {
      return send(200, { 'content-type': 'text/css' }, CSS.replaceAll('{{ORIGIN}}', origin));
    }
    if (url.pathname === '/theme.css') {
      return send(200, { 'content-type': 'text/css' }, '.theme { color: #222; }');
    }
    if (url.pathname === '/imported.css') {
      return send(200, { 'content-type': 'text/css' }, '.imported { color: #333; }');
    }
    if (url.pathname === '/app.js') {
      const js = APP_JS.replaceAll('{{ORIGIN}}', origin).replaceAll('{{HOST}}', req.headers.host);
      return send(200, { 'content-type': 'application/javascript' }, js);
    }
    if (url.pathname === '/api/data.json') {
      return send(200, { 'content-type': 'application/json' }, JSON.stringify({ value: 'ok', method: req.method }));
    }
    if (url.pathname === '/api/echo' && req.method === 'POST') {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        send(200, { 'content-type': 'application/json' }, JSON.stringify({ length: body.length, body }));
      });
      return undefined;
    }
    if (url.pathname === '/set-cookie') {
      return send(200, { 'content-type': 'text/plain', 'set-cookie': 'rwtest=one; Path=/; HttpOnly' }, 'set');
    }
    if (url.pathname === '/whoami') {
      return send(200, { 'content-type': 'text/plain' }, req.headers.cookie || 'none');
    }
    if (url.pathname === '/img/dot.png' || url.pathname === '/img.png') {
      return send(200, { 'content-type': 'image/png', 'cache-control': 'public, max-age=60' }, PNG);
    }
    if (url.pathname === '/media/sample.mp4') {
      const range = req.headers.range;
      if (range) {
        const match = /bytes=(\d*)-(\d*)/.exec(range);
        const suffix = match && !match[1] && match[2];
        const start = suffix ? Math.max(0, MP4.length - Number(match[2])) : match && match[1] ? Number(match[1]) : 0;
        const end = suffix ? MP4.length - 1 : match && match[2] ? Math.min(Number(match[2]), MP4.length - 1) : MP4.length - 1;
        const body = MP4.subarray(start, end + 1);
        return send(206, {
          'content-type': 'video/mp4',
          'content-range': `bytes ${start}-${end}/${MP4.length}`,
          'accept-ranges': 'bytes',
          'content-length': String(body.length),
        }, body);
      }
      return send(200, {
        'content-type': 'video/mp4',
        'accept-ranges': 'bytes',
        'content-length': String(MP4.length),
      }, MP4);
    }
    if (url.pathname === '/videoplayback' || url.pathname === '/videoplayback2') {
      // A stand-in for a signed media URL: the query string is the signature and
      // must arrive exactly as it was sent.
      lastQuery = url.search;
      mediaHits += 1;
      if (url.pathname === '/videoplayback' && url.searchParams.get('redirect') === '1') {
        return send(302, { location: `/videoplayback2${url.search}` }, '');
      }
      const range = req.headers.range;
      if (range) {
        const match = /bytes=(\d*)-(\d*)/.exec(range);
        const suffix = match && !match[1] && match[2];
        const start = suffix ? Math.max(0, MP4.length - Number(match[2])) : match && match[1] ? Number(match[1]) : 0;
        const end = suffix ? MP4.length - 1 : match && match[2] ? Math.min(Number(match[2]), MP4.length - 1) : MP4.length - 1;
        const body = MP4.subarray(start, end + 1);
        return send(206, {
          'content-type': 'video/mp4',
          'content-range': `bytes ${start}-${end}/${MP4.length}`,
          'accept-ranges': 'bytes',
          'content-length': String(body.length),
          etag: '"media-standin"',
        }, body);
      }
      return send(200, {
        'content-type': 'video/mp4',
        'accept-ranges': 'bytes',
        'content-length': String(MP4.length),
        etag: '"media-standin"',
      }, MP4);
    }
    if (url.pathname === '/media-document') {
      // Served from a media host but as HTML: the flag must still not touch it.
      return send(200, { 'content-type': 'text/html; charset=utf-8' }, '<!doctype html><title>media document</title><p>untouched</p>');
    }
    if (url.pathname === '/manifest.json') {
      return send(200, { 'content-type': 'application/manifest+json' }, JSON.stringify({
        name: 'rw test origin',
        start_url: '/',
        icons: [{ src: '/icon-192.png', sizes: '192x192', type: 'image/png' }],
      }));
    }
    if (url.pathname === '/redirect') {
      return send(302, { location: '/page2.html' }, '');
    }
    if (url.pathname === '/csp.html') {
      return send(200, {
        'content-type': 'text/html; charset=utf-8',
        'content-security-policy': "default-src 'none'",
        'x-frame-options': 'DENY',
        'cross-origin-opener-policy': 'same-origin',
        'cross-origin-embedder-policy': 'require-corp',
        'x-content-type-options': 'nosniff',
      }, '<!doctype html><title>csp page</title><h1 id="h">csp page</h1><script>document.title="csp ran";</script>');
    }
    return send(404, { 'content-type': 'text/plain' }, 'not found');
  });

  const wss = new WebSocketServer({ server, path: '/ws' });
  wss.on('connection', (socket) => {
    socket.on('message', (data) => socket.send(`echo:${data}`));
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    server,
    wss,
    port,
    origin: `http://127.0.0.1:${port}`,
    get lastQuery() {
      return lastQuery;
    },
    get mediaHits() {
      return mediaHits;
    },
    close: () =>
      new Promise((resolve) => {
        wss.close();
        server.close(resolve);
      }),
  };
}
