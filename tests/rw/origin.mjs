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

/**
 * Pages that each try one way out of the proxy. The target is the origin's own
 * /page2.html, so an escape is visible as a navigation to it.
 */
function escapePages(origin) {
  const away = `${origin}/page2.html`;
  const wrap = (name, script, extra = '') =>
    `<!doctype html><html><head><title>escape: ${name}</title></head><body id="escape-page">` +
    `<h1>escape: ${name}</h1>${extra}<script>${script}</script></body></html>`;

  return {
    'anchor-absolute': wrap('anchor-absolute', `var a=document.createElement('a');a.href=${JSON.stringify(away)};a.textContent='go';document.body.appendChild(a);a.click();`),
    'anchor-target-top': wrap('anchor-target-top', `var a=document.createElement('a');a.href=${JSON.stringify(away)};a.target='_top';a.textContent='go';document.body.appendChild(a);a.click();`),
    'anchor-setattribute': wrap('anchor-setattribute', `var a=document.createElement('a');a.setAttribute('href',${JSON.stringify(away)});a.textContent='go';document.body.appendChild(a);a.click();`),
    'anchor-innerhtml': wrap('anchor-innerhtml', `var d=document.createElement('div');d.innerHTML='<a id="inner" href="${away}">go</a>';document.body.appendChild(d);document.getElementById('inner').click();`),
    'meta-refresh': wrap('meta-refresh', '/* the meta tag does it */', `<meta http-equiv="refresh" content="0; url=${away}">`),
    'form-absolute': wrap('form-absolute', `var f=document.createElement('form');f.method='GET';f.action=${JSON.stringify(away)};document.body.appendChild(f);f.submit();`),
    'window-open-self': wrap('window-open-self', `window.open(${JSON.stringify(away)},'_self');`),
    'location-assign': wrap('location-assign', `location.assign(${JSON.stringify(away)});`),
    'location-replace': wrap('location-replace', `location.replace(${JSON.stringify(away)});`),
    'location-href': wrap('location-href', `location.href=${JSON.stringify(away)};`),
    'pushstate-absolute': wrap('pushstate-absolute', `history.pushState({},'',${JSON.stringify(away)});`),
    'window-location-href': wrap('window-location-href', `window.location.href=${JSON.stringify(away)};`),
    'location-bare': wrap('location-bare', `location=${JSON.stringify(away)};`),
    // The same three, with the URL assembled at runtime so the literal rewriter
    // cannot pre-route it: only the shim's call rewriting can catch these.
    'location-bare-runtime': wrap(
      'location-bare-runtime',
      `var p=decodeURIComponent(location.search.slice(1)).split('|');location=p[0]+p[1];`,
    ),
    'window-location-runtime': wrap(
      'window-location-runtime',
      `var p=decodeURIComponent(location.search.slice(1)).split('|');window.location=p[0]+p[1];`,
    ),
    'location-eval-runtime': wrap(
      'location-eval-runtime',
      `var p=decodeURIComponent(location.search.slice(1)).split('|');eval('location=' + JSON.stringify(p[0]+p[1]));`,
    ),
    // The shadow routes: every one of these reaches the native Location unless
    // the rewriter binds the names per scope. The target is assembled at runtime
    // from a query parameter so the literal rewriter cannot pre-route it.
    'shadow-window-computed': wrap(
      'shadow-window-computed',
      `var p=decodeURIComponent(location.search.slice(1)).split('|');window['location']=p[0]+p[1];`,
    ),
    'shadow-globalThis': wrap(
      'shadow-globalThis',
      `var p=decodeURIComponent(location.search.slice(1)).split('|');globalThis.location=p[0]+p[1];`,
    ),
    'shadow-destructure': wrap(
      'shadow-destructure',
      `var p=decodeURIComponent(location.search.slice(1)).split('|');({location}={location:p[0]+p[1]});`,
    ),
    'shadow-alias-href': wrap(
      'shadow-alias-href',
      `var p=decodeURIComponent(location.search.slice(1)).split('|');var l=location;l.href=p[0]+p[1];`,
    ),
    'shadow-param': wrap(
      'shadow-param',
      `var p=decodeURIComponent(location.search.slice(1)).split('|');(function(x){x.href=p[0]+p[1];})(location);`,
    ),
    'shadow-closure': wrap(
      'shadow-closure',
      `var p=decodeURIComponent(location.search.slice(1)).split('|');var get=function(){return location;};(get()).href=p[0]+p[1];`,
    ),
    'shadow-reflect-location': wrap(
      'shadow-reflect-location',
      `var p=decodeURIComponent(location.search.slice(1)).split('|');Reflect.set(location,'href',p[0]+p[1]);`,
    ),
    'shadow-reflect-window': wrap(
      'shadow-reflect-window',
      `var p=decodeURIComponent(location.search.slice(1)).split('|');Reflect.set(window,'location',p[0]+p[1]);`,
    ),
    'shadow-object-assign': wrap(
      'shadow-object-assign',
      `var p=decodeURIComponent(location.search.slice(1)).split('|');Object.assign(window,{location:p[0]+p[1]});`,
    ),
    'shadow-computed-assign': wrap(
      'shadow-computed-assign',
      `var p=decodeURIComponent(location.search.slice(1)).split('|');window['location']['assign'](p[0]+p[1]);`,
    ),
    'shadow-alias-assign': wrap(
      'shadow-alias-assign',
      `var p=decodeURIComponent(location.search.slice(1)).split('|');var a=location.assign;a.call(location,p[0]+p[1]);`,
    ),
    'shadow-for-of': wrap(
      'shadow-for-of',
      `var p=decodeURIComponent(location.search.slice(1)).split('|');for(location of [p[0]+p[1]]){}`,
    ),
    'shadow-chained': wrap(
      'shadow-chained',
      `var p=decodeURIComponent(location.search.slice(1)).split('|');var keep=top.location=parent.location=p[0]+p[1];`,
    ),
    // Scope cases: a block-local `let location` must stay local, and a global
    // write after the block must still be routed.
    'scope-block-top': wrap(
      'scope-block-top',
      `{ let location='local'; location='local-value'; } document.title='scope-block-top';`,
    ),
    'scope-block-fn': wrap(
      'scope-block-fn',
      `function f(){ { let location='local'; location='local-value'; } } f(); document.title='scope-block-fn';`,
    ),
    'scope-block-then-global': wrap(
      'scope-block-then-global',
      `function f(){ var p=decodeURIComponent(location.search.slice(1)).split('|'); { let location='local'; location='local-value'; } location=p[0]+p[1]; } f();`,
    ),
    // A module script: classic parsing throws on the export, so this one only
    // works if the rewriter falls back to a module parse.
    'shadow-module': `<!doctype html><html><head><title>escape: shadow-module</title>` +
      `<script type="module" src="/escape/module-location.js"></script></head><body id="escape-page">` +
      `<h1>escape: shadow-module</h1></body></html>`,
    // A root-relative path assigned to location: it arrives at our own root with
    // no session in it, which is what the router used to answer with "Unknown
    // config".
    'location-root-relative': wrap('location-root-relative', `location='/page2.html';`),
    // A page that decides it is somewhere it should not be and navigates to its
    // canonical URL: the exact shape of a player that finds itself rewritten.
    'surface-consistency': wrap(
      'surface-consistency',
      `var agree = top.location.href === location.href
        && document.URL === location.href
        && document.documentURI === location.href
        && String(location) === location.href;
       if (!agree) { location.replace(${JSON.stringify(away)}); }`,
    ),
    'canonical-link': wrap(
      'canonical-link',
      `var link = document.querySelector('link[rel=canonical]');
       if (link && link.href !== location.href) { location.replace(link.href); }`,
      `<link rel="canonical" href="${away}">`,
    ),
  };
}

/** The escape matrix's page names, so a suite can exercise every one of them. */
export function escapePageNames() {
  return Object.keys(escapePages('http://origin.test'));
}

export async function startOrigin() {
  const hits = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://origin.test');
    hits.push(`${req.method} ${url.pathname}`);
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
    if (url.pathname === '/escape/module-location.js') {
      return send(
        200,
        { 'content-type': 'application/javascript' },
        `export const marker = 1;\nvar p=decodeURIComponent(location.search.slice(1)).split('|');location=p[0]+p[1];\n`,
      );
    }
    if (url.pathname.startsWith('/escape/') && url.pathname.endsWith('.html')) {
      const name = url.pathname.slice('/escape/'.length, -'.html'.length);
      const pages = escapePages(origin);
      if (pages[name]) return send(200, { 'content-type': 'text/html; charset=utf-8' }, pages[name]);
      return send(404, { 'content-type': 'text/plain' }, 'no such escape page');
    }
    if (url.pathname === '/frame-writer') {
      // The escape that gets past every wrapper in the top document: a frame
      // with its own History object writes the top document's URL natively.
      return send(200, { 'content-type': 'text/html; charset=utf-8' }, `<!doctype html><title>frame writer</title>
<body><h1>frame writer</h1><div id="out">pending</div>
<script>
var frame = document.createElement('iframe');
frame.id = 'blank';
document.body.appendChild(frame);
try {
  frame.contentWindow.eval("History.prototype.replaceState.call(parent.history, null, '', '/watch?v=frame'); parent.document.getElementById('out').textContent = 'frame wrote';");
} catch (e) { document.getElementById('out').textContent = 'frame error ' + e; }
</script></body>`);
    }
    if (url.pathname === '/watch') {
      // A page that writes a pretty path of its own onto our origin, the way a
      // real watch page does. The address bar must stay on a URL the engine can
      // serve again, or reload and copy-link break.
      return send(200, { 'content-type': 'text/html; charset=utf-8' }, `<!doctype html><title>watch page</title>
<body><h1>watch page</h1><p id="ok">rendered</p>
<script>
// The page moves its own address to a new watch URL, exactly as a real page
// does after a soft navigation. It must land on a URL the engine can serve.
window.__writeError = '';
try { history.replaceState(history.state, document.title, '/watch?v=other'); } catch (e) { window.__writeError = String(e); }
// Compiled page code sometimes reaches the method through the prototype, which
// walks past a wrapper that only shadows the instance.
try { History.prototype.replaceState.call(history, history.state, document.title, '/watch?v=prototype'); } catch (e) { window.__writeError = String(e); }
</script></body>`);
    }
    if (url.pathname === '/escape/churn.html') {
      // A page that mutates its DOM hard, the way a heavy app does. With a DOM
      // observer stripping attributes this is where the renderer died.
      return send(200, { 'content-type': 'text/html; charset=utf-8' }, `<!doctype html><title>churn</title>
<body id="escape-page"><h1>churn</h1><div id="host"></div>
<script>
var host = document.getElementById('host');
var n = 0;
function tick() {
  for (var i = 0; i < 200; i += 1) {
    var s = document.createElement('script');
    s.setAttribute('integrity', 'sha384-not-a-real-hash');
    s.textContent = '';
    host.appendChild(s);
    s.remove();
  }
  n += 1;
  document.title = 'churn ' + n;
  if (n < 400) setTimeout(tick, 0);
}
tick();
</script></body>`);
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
    if (url.pathname === '/redirect-to') {
      // A redirect the site itself hands out, to any absolute URL: the proxy has
      // to rewrite the Location it forwards, or the tab follows it out.
      return send(302, { location: url.searchParams.get('to') || '/page2.html' }, '');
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
    get hits() {
      return hits;
    },
    close: () =>
      new Promise((resolve) => {
        wss.close();
        server.close(resolve);
      }),
  };
}
