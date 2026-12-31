import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';

import { startOrigin } from './origin.mjs';

/**
 * End-to-end check of the server-side engine: one real worker app, one real
 * origin, real HTTP requests, then a real browser.
 *
 * Run: node tests/rw/e2e.mjs
 */

process.env.XSAFE_DATA_DIR = '/tmp/xsafe-rw-e2e';
process.env.XSAFE_CONFIGS_DIR = '/tmp/xsafe-rw-e2e-configs';

const results = [];
function check(name, fn) {
  try {
    fn();
    results.push({ name, ok: true });
    console.log(`PASS ${name}`);
  } catch (err) {
    results.push({ name, ok: false, error: err.message });
    console.log(`FAIL ${name}: ${err.message}`);
  }
}

const { createWorkerApp } = await import('../../src/worker.js');
const { SessionStore } = await import('../../src/store.js');
const { Blocklist } = await import('../../src/blocklist.js');
const { createRewriteWsHandler } = await import('../../src/rw/ws.js');

fs.rmSync('/tmp/xsafe-rw-e2e', { recursive: true, force: true });

const origin = await startOrigin();
const store = await new SessionStore({ dir: '/tmp/xsafe-rw-e2e', config: 'direct' }).load();
const session = store.create({ label: 'e2e' });
const blocklist = new Blocklist({ dataDir: '/tmp/xsafe-rw-e2e' });

const app = createWorkerApp({ configId: 'direct', store, base: '/direct', internalToken: '', blocklist });
const server = http.createServer((req, res) => app(req, res));
const handleWs = createRewriteWsHandler({ base: '/direct', store });
server.on('upgrade', (req, socket, head) => {
  if (!handleWs(req, socket, head)) socket.destroy();
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;

const base = `http://127.0.0.1:${port}/direct/${session.hash}/rw`;
const site = `${base}/http/127.0.0.1:${origin.port}`;
const pageUrl = `${site}/index.html`;
const prefix = `/direct/${session.hash}`;

const get = (url, options = {}) => fetch(url, { redirect: 'manual', ...options });

// ---- milestone 1: a static page through the rewrite ----------------------

const pageResponse = await get(pageUrl);
const html = await pageResponse.text();
check('page is served 200', () => assert.equal(pageResponse.status, 200));
check('title is intact', () => assert.match(html, /<title>rw test origin<\/title>/));
check('shim is injected before page scripts', () => {
  const shim = html.indexOf('_xsafe/shim.js');
  const app = html.indexOf('/app.js');
  assert.ok(shim > 0 && app > shim, `shim at ${shim}, app at ${app}`);
});
check('root-relative stylesheet rewritten', () => assert.match(html, new RegExp(`href="${prefix}/rw/http/127\\.0\\.0\\.1:${origin.port}/style\\.css"`)));
check('absolute image rewritten', () => assert.match(html, new RegExp(`src="${prefix}/rw/http/127\\.0\\.0\\.1:${origin.port}/img/dot\\.png"`)));
check('integrity removed from proxied stylesheet', () => assert.doesNotMatch(html, /integrity=/));
check('root-relative link rewritten', () => assert.match(html, new RegExp(`href="${prefix}/rw/http/127\\.0\\.0\\.1:${origin.port}/page2\\.html"`)));
check('protocol-relative link rewritten', () => assert.match(html, new RegExp(`href="${prefix}/rw/http/127\\.0\\.0\\.1:${origin.port}/page2\\.html"`)));
check('inline style url rewritten', () => assert.match(html, new RegExp(`url\\('?${prefix}/rw/http/127\\.0\\.0\\.1:${origin.port}/img/dot\\.png'?\\)`)));
check('video source rewritten', () => assert.match(html, new RegExp(`src="${prefix}/rw/http/127\\.0\\.0\\.1:${origin.port}/media/sample\\.mp4"`)));

const cssResponse = await get(`${site}/style.css`);
const css = await cssResponse.text();
check('css root-relative url rewritten', () => assert.match(css, new RegExp(`url\\(${prefix}/rw/http/127\\.0\\.0\\.1:${origin.port}/img/dot\\.png\\)`)));
check('css relative url untouched', () => assert.match(css, /url\(\.\.\/img\/dot\.png\)/));
check('css absolute url rewritten', () => assert.match(css, new RegExp(`url\\(${prefix}/rw/http/127\\.0\\.0\\.1:${origin.port}/img/dot\\.png\\)`)));
check('css @import rewritten', () => assert.match(css, new RegExp(`@import "${prefix}/rw/http/127\\.0\\.0\\.1:${origin.port}/imported\\.css"`)));

const jsResponse = await get(`${site}/app.js`);
const js = await jsResponse.text();
// A URL literal in a script is rewritten to a URL the page can still parse:
// page code hands these strings to `new URL(…)`, which throws on a relative
// path and takes the whole module down with it.
check('js absolute url rewritten to an absolute proxied url', () => {
  const match = new RegExp(`"(http://[^"]*${prefix}/rw/http/127\\.0\\.0\\.1:${origin.port}/api/data\\.json)"`).exec(js);
  assert.ok(match, `no absolute proxied url in the rewritten script: ${js.slice(0, 200)}`);
  assert.equal(new URL(match[1]).pathname.startsWith(`${prefix}/rw/`), true);
});
check('js document.domain replaced with the site host', () => assert.match(js, new RegExp(`"127\\.0\\.0\\.1:${origin.port}"`)));
check('js ws url rewritten', () => assert.match(js, new RegExp(`/direct/${session.hash}/rw/ws/127\\.0\\.0\\.1:${origin.port}/ws`)));

const imageResponse = await get(`${site}/img/dot.png`);
const imageBytes = Buffer.from(await imageResponse.arrayBuffer());
check('image bytes pass through unchanged', () => assert.equal(imageBytes.length, fs.statSync('tests/rw/fixtures/dot.png').size));
check('image content type kept', () => assert.equal(imageResponse.headers.get('content-type'), 'image/png'));

// ---- milestone 2: JSON, POST bodies, cookies, redirects -----------------

const apiResponse = await get(`${site}/api/data.json`);
const api = await apiResponse.json();
check('json endpoint reached through the rewrite', () => assert.equal(api.value, 'ok'));

const echoResponse = await get(`${site}/api/echo`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ hello: 'world', n: 42 }),
});
const echo = await echoResponse.json();
check('post body reaches the site intact', () => assert.deepEqual(JSON.parse(echo.body), { hello: 'world', n: 42 }));

await get(`${site}/set-cookie`);
const whoami = await (await get(`${site}/whoami`)).text();
check('server-side cookie jar carries the cookie back', () => assert.match(whoami, /rwtest=one/));

const redirect = await get(`${site}/redirect`);
check('redirect is pointed at our path', () =>
  assert.equal(redirect.headers.get('location'), `/direct/${session.hash}/rw/http/127.0.0.1:${origin.port}/page2.html`));

// ---- milestone 3: media, Range, streaming -------------------------------

const fullVideo = await get(`${site}/media/sample.mp4`);
check('video is served with accept-ranges', () => assert.equal(fullVideo.headers.get('accept-ranges'), 'bytes'));

const ranged = await get(`${site}/media/sample.mp4`, { headers: { range: 'bytes=100-299' } });
const rangedBytes = Buffer.from(await ranged.arrayBuffer());
check('range request returns 206', () => assert.equal(ranged.status, 206));
check('range request returns exactly the bytes asked for', () => assert.equal(rangedBytes.length, 200));
check('content-range is correct', () =>
  assert.equal(ranged.headers.get('content-range'), `bytes 100-299/${fs.statSync('tests/rw/fixtures/sample.mp4').size}`));

const openEnded = await get(`${site}/media/sample.mp4`, { headers: { range: 'bytes=1000-' } });
check('open-ended range returns 206', () => assert.equal(openEnded.status, 206));

const suffix = await get(`${site}/media/sample.mp4`, { headers: { range: 'bytes=-100' } });
const suffixBytes = Buffer.from(await suffix.arrayBuffer());
check('suffix range returns the last bytes', () => assert.equal(suffixBytes.length, 100));

// ---- milestone 4: headers that would block us ---------------------------

const cspPage = await get(`${site}/csp.html`);
check('csp header is dropped', () => assert.equal(cspPage.headers.get('content-security-policy'), null));
check('x-frame-options is dropped', () => assert.equal(cspPage.headers.get('x-frame-options'), null));
check('coop is dropped', () => assert.equal(cspPage.headers.get('cross-origin-opener-policy'), null));
check('coep is dropped', () => assert.equal(cspPage.headers.get('cross-origin-embedder-policy'), null));
check('harmless headers are kept', () => assert.equal(cspPage.headers.get('x-content-type-options'), 'nosniff'));

// ---- a path asked of our own origin ------------------------------------

const strayResponse = await get(`http://127.0.0.1:${port}/stray.png`, { headers: { referer: pageUrl } });
check('a stray path is redirected onto the session path', () =>
  assert.equal(strayResponse.headers.get('location'), `/direct/${session.hash}/rw/http/127.0.0.1:${origin.port}/stray.png`));
const strayWithoutReferer = await get(`http://127.0.0.1:${port}/stray.png`);
check('a stray path with no proxied referer is not redirected', () => assert.equal(strayWithoutReferer.headers.get('location'), null));

const manifest = await get(`${site}/manifest.json`);
const manifestBody = await manifest.json();
check('manifest icon paths are rewritten', () => assert.match(manifestBody.icons[0].src, new RegExp(`^/direct/${session.hash}/rw/http/127\\.0\\.0\\.1:${origin.port}/icon-192\\.png$`)));

// ---- one composer for proxied URLs -------------------------------------

const { encodeWithBase, parseProxyPath } = await import('../../src/rw/url.js');
check('the server composer puts rw/<scheme>/ before the host', () => {
  const composed = encodeWithBase(`/direct/${session.hash}`, 'https://www.youtube.com/watch?v=jNQXAC9IVRw');
  assert.equal(composed, `/direct/${session.hash}/rw/https/www.youtube.com/watch?v=jNQXAC9IVRw`);
  assert.ok(composed.indexOf('/rw/https/') < composed.indexOf('www.youtube.com'));
});

// A target can reach a composer without its scheme (an input box, a decoded
// handoff, a string a page built from host + pathname). Dropping the segment
// then produces /rw/<host>/<path>, where the host sits in the scheme position
// and the engine cannot parse the path at all.
check('the server composer resolves a scheme-less target instead of dropping the scheme', () => {
  const composed = encodeWithBase(`/direct/${session.hash}`, 'www.youtube.com/watch?v=jNQXAC9IVRw');
  assert.equal(composed, `/direct/${session.hash}/rw/https/www.youtube.com/watch?v=jNQXAC9IVRw`);
  assert.ok(composed.indexOf('/rw/https/') < composed.indexOf('www.youtube.com'));
});

check('a proxied path with no scheme segment still names a host and a scheme', () => {
  const parsed = parseProxyPath('/rw/www.youtube.com/watch');
  assert.deepEqual(parsed, { scheme: 'https', host: 'www.youtube.com', path: '/watch' });
  assert.equal(parseProxyPath('/rw/notahost/x'), null);
});

// The sign-in page's module builds a URL parser with `new URL(a, "https://a")`
// and hands rewritten literals to `new URL(…)`. Both throw on a relative path,
// and the throw killed the module before it wired any handler.
const { rewriteJs } = await import('../../src/rw/js.js');
const proxyModule = await import('../../src/rw/proxy.js');

check('a URL literal used as a base stays absolute', () => {
  const rewritten = rewriteJs('var b=new URL(a,"https://a")', {
    base: `/direct/${session.hash}`,
    pageUrl: 'https://accounts.google.com/v3/signin/identifier',
    selfOrigin: `http://127.0.0.1:${port}`,
  });
  assert.equal(rewritten, 'var b=new URL(a,"https://a")');
});

check('a rewritten URL literal is still a valid URL', () => {
  const rewritten = rewriteJs('var u="https://play.google.com/log?format=json&hasfast=true"', {
    base: `/direct/${session.hash}`,
    pageUrl: 'https://accounts.google.com/v3/signin/identifier',
    selfOrigin: `http://127.0.0.1:${port}`,
  });
  const literal = /"([^"]+)"/.exec(rewritten);
  assert.ok(literal, rewritten);
  const parsed = new URL(literal[1]);
  assert.equal(parsed.pathname.startsWith(`/direct/${session.hash}/rw/https/play.google.com`), true);
});

// A fresh browser that only has the session hash has to see the same jar: the
// hash is the credential, and nothing per-browser may enter the key.
const sessionRoot = site.slice(0, site.indexOf('/rw/'));
const cookieA = await fetch(`${sessionRoot}/_cookies`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({
    url: `http://127.0.0.1:${origin.port}/`,
    cookies: [{ name: 'shared', value: 'yes', domain: '127.0.0.1', path: '/' }],
  }),
});
const cookieB = await fetch(`${sessionRoot}/_cookies?url=${encodeURIComponent(`http://127.0.0.1:${origin.port}/`)}`);
const cookieBJson = await cookieB.json();

check('a proxied document sets the session cookie the router fallback reads', () => {
  const header = String(pageResponse.headers.get('set-cookie') || '');
  assert.match(header, new RegExp(`xsafe_session=direct/${session.hash}`));
});

// The cookie carries a bearer credential, so a script must not be able to read
// it, and it must only be marked Secure where it can actually be stored.
check('a proxied document remembers its site for paths with no referer', () => {
  const header = String(pageResponse.headers.get('set-cookie') || '');
  assert.match(header, new RegExp(`xsafe_site=http://127\\.0\\.0\\.1:${origin.port}`));
});

check('the session cookie is HttpOnly', () => {
  const header = String(pageResponse.headers.get('set-cookie') || '');
  assert.match(header, /; HttpOnly/);
});

check('the session cookie is not Secure over plain http', () => {
  const header = String(pageResponse.headers.get('set-cookie') || '');
  assert.equal(/; Secure/.test(header), false, header);
});

check('the session cookie is Secure when the request arrived over https', () => {
  const { sessionCookieHeader } = proxyModule;
  const secure = sessionCookieHeader({ config: 'direct', hash: 'abc', secure: true });
  const plain = sessionCookieHeader({ config: 'direct', hash: 'abc', secure: false });
  assert.match(secure, /; Secure$/);
  assert.equal(/; Secure/.test(plain), false);
  assert.match(plain, /HttpOnly/);
});

check('the jar is keyed by session alone: another client reads the same cookie', () => {
  assert.equal(cookieA.status, 200);
  const names = (cookieBJson.cookies || []).map((cookie) => `${cookie.name}=${cookie.value}`);
  assert.ok(names.includes('shared=yes'), `second client saw ${JSON.stringify(names)}`);
});


// ---- the browser -------------------------------------------------------

const { default: puppeteer } = await import('puppeteer-core');

const browser = await puppeteer.launch({
  executablePath: '/usr/bin/google-chrome',
  headless: true,
  args: ['--no-sandbox', '--disable-dev-shm-usage', '--autoplay-policy=no-user-gesture-required'],
});
const browserReport = {};
try {
  const page = await browser.newPage();
  await page.setViewport({ width: 900, height: 700 });
  const errors = [];
  const requests = [];
  page.on('pageerror', (err) => errors.push(String(err)));
  page.on('request', (req) => requests.push(req.url()));
  page.on('requestfailed', (req) => errors.push(`failed ${req.url()} ${req.failure()?.errorText}`));
  await page.goto(pageUrl, { waitUntil: 'networkidle2', timeout: 30000 });
  await page.waitForFunction(
    () =>
      ['js-out', 'fetch-out', 'ws-out', 'domain-out'].every((id) => {
        const el = document.getElementById(id);
        return el && !/waiting/.test(el.textContent);
      }),
    { timeout: 20000 },
  ).catch(() => {});
  browserReport.title = await page.title();
  browserReport.text = await page.evaluate(() => ({
    heading: document.getElementById('heading')?.textContent,
    js: document.getElementById('js-out')?.textContent,
    fetch: document.getElementById('fetch-out')?.textContent,
    ws: document.getElementById('ws-out')?.textContent,
    domain: document.getElementById('domain-out')?.textContent,
    dotNaturalWidth: document.getElementById('dot')?.naturalWidth,
    styledBackground: getComputedStyle(document.getElementById('styled')).backgroundImage,
    videoReadyState: document.getElementById('video')?.readyState,
    videoDuration: document.getElementById('video')?.duration,
    linkHref: document.getElementById('root')?.href,
  }));
  browserReport.composer = await page.evaluate(() => {
    const compose = window.__xsafeCompose;
    if (!compose) return null;
    return {
      absolute: compose.rwPath('/direct', 'abcdefghijklmnop', 'https://www.youtube.com/watch?v=jNQXAC9IVRw'),
      schemeLess: compose.rwPath('/direct', 'abcdefghijklmnop', 'www.youtube.com/watch?v=jNQXAC9IVRw'),
      protocolRelative: compose.rwPath('/direct', 'abcdefghijklmnop', '//www.youtube.com/watch?v=jNQXAC9IVRw'),
    };
  });
  browserReport.toolbar = await page.evaluate(async () => {
    const host = document.getElementById('xsafe-toolbar');
    const root = host && host.shadowRoot;
    const input = root && root.querySelector('#address');
    const shield = root && root.querySelector('.shield');
    const levels = root ? root.querySelectorAll('.level') : [];
    const base = window.__xsafe?.base || '';
    const state = () => fetch(location.origin + base + '/_blocker', { cache: 'no-store' }).then((r) => r.json()).catch(() => null);
    const before = await state();
    if (shield) shield.click();
    await new Promise((resolve) => setTimeout(resolve, 500));
    const after = await state();
    return {
      present: Boolean(host),
      address: input ? input.value : null,
      levels: levels.length,
      blocked: root ? root.querySelector('.badge')?.textContent : null,
      enabledBefore: before ? before.enabled : null,
      enabledAfter: after ? after.enabled : null,
      pressedAfterClick: shield ? shield.getAttribute('aria-pressed') : null,
    };
  });

  browserReport.frameToolbar = await page.evaluate(async (url) => {
    const frame = document.createElement('iframe');
    frame.src = url;
    document.body.appendChild(frame);
    await new Promise((resolve) => {
      frame.addEventListener('load', resolve, { once: true });
      setTimeout(resolve, 4000);
    });
    try {
      return Boolean(frame.contentDocument.getElementById('xsafe-toolbar'));
    } catch (error) {
      return 'cross-origin frame';
    }
  }, pageUrl);

  browserReport.errors = errors;
  browserReport.requests = requests;
  await page.screenshot({ path: '/tmp/rw-browser.png', fullPage: false });

  const cspPageTab = await browser.newPage();
  await cspPageTab.goto(`${site}/csp.html`, { waitUntil: 'domcontentloaded', timeout: 20000 });
  browserReport.cspTitle = await cspPageTab.title();
  await cspPageTab.close();

  // A page that writes a pretty path of its own onto our origin, the way a real
  // watch page does. The address bar must stay on a URL the engine can serve.
  const historyTab = await browser.newPage();
  await historyTab.goto(`${site}/watch?v=jNQXAC9IVRw`, { waitUntil: 'domcontentloaded', timeout: 20000 });
  await new Promise((resolve) => setTimeout(resolve, 600));
  browserReport.history = await historyTab.evaluate(() => ({
    href: location.href,
    title: document.title,
    rendered: document.getElementById('ok')?.textContent,
    writeError: window.__writeError,
  }));
  await historyTab.close();

  // The same thing done from a frame's own realm, which no wrapper in this
  // document can intercept: the address bar has to be repaired after the fact.
  const frameTab = await browser.newPage();
  await frameTab.goto(`${site}/frame-writer`, { waitUntil: 'domcontentloaded', timeout: 20000 });
  await new Promise((resolve) => setTimeout(resolve, 900));
  browserReport.frameWriter = await frameTab.evaluate(() => ({
    href: location.href,
    out: document.getElementById('out')?.textContent,
  }));
  await frameTab.close();
} finally {
  await browser.close();
}

check('browser: title comes from the site', () => assert.equal(browserReport.title, 'rw test origin'));
check('browser: page scripts ran', () => assert.equal(browserReport.text.heading, 'rw test origin'));
check('browser: fetch to a root-relative path worked', () => assert.equal(browserReport.text.fetch, 'fetch:ok'));
check('browser: absolute URL in a script worked', () => assert.equal(browserReport.text.js, 'absolute:ok'));
check('browser: document.domain and location.host are the site', () =>
  assert.equal(browserReport.text.domain, `127.0.0.1|127.0.0.1:${origin.port}`));
check('browser: websocket echoed through us', () => assert.equal(browserReport.text.ws, 'ws:echo:hello'));
check('browser: image rendered', () => assert.equal(browserReport.text.dotNaturalWidth, 8));
check('browser: inline style url resolved', () => assert.match(browserReport.text.styledBackground, /dot\.png/));
check('browser: video is playable', () => assert.ok(browserReport.text.videoReadyState >= 1));
check('browser: video duration read', () => assert.ok(browserReport.text.videoDuration > 2));
check('browser: no page errors', () => assert.deepEqual(browserReport.errors, []));
check('browser: csp page script ran', () => assert.equal(browserReport.cspTitle, 'csp ran'));
check('browser: a page that writes its own pretty path keeps the address bar servable', () => {
  const history = browserReport.history || {};
  assert.equal(history.title, 'watch page');
  assert.equal(history.rendered, 'rendered');
  assert.equal(history.writeError, '', `the page's own history write failed: ${history.writeError}`);
  assert.ok(
    String(history.href).includes('/rw/http/127.0.0.1:') && String(history.href).includes('/watch?v=prototype'),
    `address bar left the proxied space or lost the page's own URL: ${history.href}`,
  );
});

check('browser: a frame writing the top URL natively is repaired into the rw space', () => {
  const frame = browserReport.frameWriter || {};
  assert.equal(frame.out, 'frame wrote');
  assert.ok(
    String(frame.href).includes('/rw/http/127.0.0.1:') && String(frame.href).includes('/watch?v=frame'),
    `address bar left the proxied space: ${frame.href}`,
  );
});

check('browser: the toolbar is injected into a rewritten page', () => {
  const toolbar = browserReport.toolbar || {};
  assert.equal(toolbar.present, true, 'no toolbar host in the document');
  assert.ok(toolbar.address && toolbar.address.includes('127.0.0.1:'), `address box shows ${toolbar.address}`);
  assert.equal(toolbar.levels, 2);
  assert.ok(String(toolbar.blocked || '').includes('blocked'));
});

check('browser: the toolbar ad-block control changes the stored blocker state', () => {
  const toolbar = browserReport.toolbar || {};
  assert.equal(toolbar.enabledBefore, true, JSON.stringify(toolbar));
  assert.equal(toolbar.enabledAfter, false, JSON.stringify(toolbar));
  assert.equal(toolbar.pressedAfterClick, 'false');
});

check('browser: a frame does not get a toolbar', () => assert.equal(browserReport.frameToolbar, false));

check('browser: the shared composer emits the rw shape', () =>
  assert.equal(browserReport.composer?.absolute, '/direct/abcdefghijklmnop/rw/https/www.youtube.com/watch?v=jNQXAC9IVRw'));

check('browser: the shared composer resolves a scheme-less target to https', () => {
  assert.equal(browserReport.composer?.schemeLess, '/direct/abcdefghijklmnop/rw/https/www.youtube.com/watch?v=jNQXAC9IVRw');
  assert.equal(browserReport.composer?.protocolRelative, '/direct/abcdefghijklmnop/rw/https/www.youtube.com/watch?v=jNQXAC9IVRw');
});

console.log('\nbrowser report:', JSON.stringify(browserReport, null, 2));

await origin.close();
server.close();
await store.close();

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
if (failed.length) {
  for (const item of failed) console.log(`  - ${item.name}: ${item.error}`);
  process.exit(1);
}
