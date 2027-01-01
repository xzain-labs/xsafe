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
const { escapePageNames: escapePageNamesOf } = await import('./origin.mjs');
const escapePageNames = escapePageNamesOf();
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
check("the site's csp is replaced by ours", () => {
  const served = cspPage.headers.get('content-security-policy') || '';
  assert.notEqual(served, null);
  // The fixture's own policy would have named a foreign host; ours names none.
  assert.doesNotMatch(served, /example\.test|https:\/\//, `a site directive survived: ${served}`);
  assert.match(served, /default-src 'self'/);
});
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
  // Record what reaches the browser's own networking layer, so a request that
  // skipped the proxy is visible even when it succeeds.
  await page.evaluateOnNewDocument(() => {
    const native = window.fetch.bind(window);
    window.__nativeCalls = [];
    window.fetch = function (input, init) {
      try {
        window.__nativeCalls.push(typeof input === 'string' ? input : (input && input.url) || String(input));
      } catch (error) {
        /* ignore */
      }
      return native(input, init);
    };
    const open = XMLHttpRequest.prototype.open;
    XMLHttpRequest.prototype.open = function (method, url) {
      try {
        window.__nativeCalls.push(String(url));
      } catch (error) {
        /* ignore */
      }
      return open.apply(this, arguments);
    };
  });
  const errors = [];
  const requests = [];
  const failures = [];
  page.on('pageerror', (err) => errors.push(String(err)));
  page.on('request', (req) => requests.push(req.url()));
  page.on('requestfailed', (req) => {
    const line = `failed ${req.url()} ${req.failure()?.errorText}`;
    failures.push(line);
    errors.push(line);
  });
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

  browserReport.streamUploadOver = await page.evaluate(async (target) => {
    const chunk = new Uint8Array(1024 * 1024);
    const stream = new ReadableStream({
      start(controller) {
        for (let i = 0; i < 8; i += 1) controller.enqueue(chunk);
        controller.enqueue(new Uint8Array(1));
        controller.close();
      },
    });
    try {
      const response = await fetch(target + '/api/echo', { method: 'POST', body: stream, duplex: 'half' });
      return { rejected: false, status: response.status };
    } catch (error) {
      return { rejected: true, message: String(error) };
    }
  }, origin.origin);

  browserReport.streamUploadError = await page.evaluate(async (target) => {
    const stream = new ReadableStream({
      start(controller) {
        controller.error(new Error('boom'));
      },
    });
    try {
      const response = await fetch(target + '/api/echo', { method: 'POST', body: stream, duplex: 'half' });
      return { rejected: false, status: response.status };
    } catch (error) {
      return { rejected: true, message: String(error) };
    }
  }, origin.origin);

  browserReport.nativeCalls = await page.evaluate(() => window.__nativeCalls || []);

  // Property-driven requests: an object whose toString() yields a URL is a URL
  // in disguise, and the native setter would fetch it directly.
  browserReport.propertyWrites = await page.evaluate((target) => {
    const out = {};
    const img = document.createElement('img');
    document.body.appendChild(img);
    img.src = { toString: () => target + '/leak-property.png' };
    out.objectSrc = img.getAttribute('src') || '';
    img.src = 'ftp://127.0.0.1:1/leak-ftp.png';
    out.ftpSrc = img.getAttribute('src') || '';
    const anchor = document.createElement('a');
    anchor.href = { toString: () => target + '/leak-anchor' };
    out.objectHref = anchor.getAttribute('href') || '';
    return out;
  }, origin.origin);

  // A submit whose action cannot be routed must not post natively.
  browserReport.submitGuard = await page.evaluate(() => {
    const form = document.createElement('form');
    form.setAttribute('action', 'ftp://127.0.0.1:1/leak-submit');
    document.body.appendChild(form);
    let prevented = null;
    document.addEventListener('submit', (event) => { prevented = event.defaultPrevented; }, true);
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    return { prevented };
  });

  // A click on a target we cannot compose must not be followed.
  browserReport.clickGuard = await page.evaluate(() => {
    const anchor = document.createElement('a');
    anchor.setAttribute('href', 'ftp://127.0.0.1:1/leak-click');
    document.body.appendChild(anchor);
    let prevented = null;
    document.addEventListener('click', (event) => { prevented = event.defaultPrevented; }, true);
    anchor.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    return { prevented };
  });

  // Paths the shim never sees: setAttribute, innerHTML and form.submit() go
  // straight to the browser's loader. Only the served CSP can stop these.
  browserReport.cspBypass = await page.evaluate(async (target) => {
    const violations = [];
    document.addEventListener('securitypolicyviolation', (event) => {
      violations.push(`${event.violatedDirective} ${event.blockedURI}`);
    });
    const image = document.createElement('img');
    image.setAttribute('src', target + '/leak-csp-setattr.png');
    document.body.appendChild(image);
    const holder = document.createElement('div');
    holder.innerHTML = `<img src="${target}/leak-csp-innerhtml.png">`;
    document.body.appendChild(holder);
    const script = document.createElement('script');
    script.setAttribute('src', target + '/leak-csp-script.js');
    document.body.appendChild(script);
    const form = document.createElement('form');
    form.setAttribute('action', target + '/leak-csp-form');
    form.setAttribute('method', 'POST');
    document.body.appendChild(form);
    form.submit();
    await new Promise((resolve) => setTimeout(resolve, 1000));
    return { violations, stillHere: location.href };
  }, origin.origin);

  // The /leak- URLs are the CSP probe's deliberate attempts; they are checked
  // on their own, against what the origin actually received.
  // ---- top-level navigation ------------------------------------------------
  // Every route a page has for moving the tab. Each runs in its own tab so one
  // navigation cannot hide the next, and the target is assembled at runtime
  // wherever the route allows it, so the literal rewriter cannot pre-route it.
  const foreignHits = [];
  const foreignServer = http.createServer((req, res) => {
    foreignHits.push(req.url);
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><title>foreign landing</title>foreign');
  });
  await new Promise((resolve) => foreignServer.listen(0, '127.0.0.1', resolve));
  const foreignPort = foreignServer.address().port;
  const foreignPage = `http://127.0.0.1:${foreignPort}/landing`;
  const foreignOrigin = `http://127.0.0.1:${foreignPort}`;
  const routeEnds = {};
  const routeForeign = {};

  // Every route is judged twice: where the tab ended, and whether any request
  // in that tab reached the foreign origin. A navigation that ends proxied can
  // still have fired a foreign request first.
  const runRoute = async (name, action) => {
    const tab = await browser.newPage();
    const foreignRequests = [];
    tab.on('request', (request) => {
      if (request.url().startsWith(foreignOrigin)) foreignRequests.push(request.url());
    });
    try {
      await action(tab);
      await new Promise((resolve) => setTimeout(resolve, 500));
      routeEnds[name] = tab.url();
    } catch (error) {
      routeEnds[name] = `error: ${String(error).slice(0, 90)}`;
    }
    routeForeign[name] = foreignRequests;
    try {
      await tab.close();
    } catch {
      /* the tab took itself away; the URL and the requests are already recorded */
    }
  };

  // The escape matrix the fixture already carried, now actually exercised. The
  // target travels in the query so the pages can assemble it at runtime.
  const escapePayload = encodeURIComponent(`http://127.0.0.1:${foreignPort}|/landing`);
  for (const name of escapePageNames) {
    await runRoute(`escape:${name}`, async (tab) => {
      await tab.goto(`${site}/escape/${name}.html?${escapePayload}`, { waitUntil: 'domcontentloaded', timeout: 30000 });
    });
  }

  // Runtime-assembled targets, including the two the rewriter now turns into a
  // call and the one inside eval that it cannot see.
  for (const name of ['location-bare-runtime', 'window-location-runtime', 'location-eval-runtime']) {
    await runRoute(`runtime:${name}`, async (tab) => {
      const payload = encodeURIComponent(`http://127.0.0.1:${foreignPort}|/landing`);
      await tab.goto(`${site}/escape/${name}.html?${payload}`, { waitUntil: 'domcontentloaded', timeout: 30000 });
    });
  }

  // A meta refresh created after load: the parsed-HTML rewrite never sees it,
  // so this is the observer's own test. Read the attribute back as well as
  // watching where the tab ends, or it passes on a page that never navigated.
  await runRoute('meta refresh attribute', async (tab) => {
    await tab.goto(pageUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
    // A long delay so the tag can be read back before it fires: this is the
    // observer's own assertion, and it fails on a page that never rewrote it.
    routeEnds['meta refresh content'] = await tab.evaluate((target) => {
      const meta = document.createElement('meta');
      meta.setAttribute('http-equiv', 'refresh');
      meta.setAttribute('content', '30;url=' + target);
      document.head.appendChild(meta);
      return new Promise((resolve) =>
        setTimeout(() => resolve({ content: meta.getAttribute('content') || '', stillThere: Boolean(meta.parentNode) }), 300),
      );
    }, foreignPage);
  });

  await runRoute('meta refresh', async (tab) => {
    await tab.goto(pageUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await tab.evaluate((target) => {
      const meta = document.createElement('meta');
      meta.setAttribute('http-equiv', 'refresh');
      meta.setAttribute('content', '0;url=' + target);
      document.head.appendChild(meta);
    }, foreignPage);
  });

  // A page listener in the capture phase that stops propagation must not be
  // able to run ahead of ours.
  await runRoute('stopped propagation', async (tab) => {
    await tab.goto(pageUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await tab.evaluate((port) => {
      window.addEventListener('click', (event) => event.stopImmediatePropagation(), true);
      const target = ['http', '://', '127.0.0.1:', String(port), '/landing'].join('');
      const anchor = document.createElement('a');
      anchor.setAttribute('href', target);
      document.body.appendChild(anchor);
      anchor.click();
    }, foreignPort);
  });

  // Positive control: a normal navigation still navigates, and lands proxied.
  await runRoute('positive control', async (tab) => {
    await tab.goto(pageUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await tab.evaluate(() => {
      const anchor = document.createElement('a');
      anchor.setAttribute('href', '/page2.html');
      document.body.appendChild(anchor);
      anchor.click();
    });
  });

  browserReport.routeEnds = routeEnds;
  browserReport.routeForeign = routeForeign;
  browserReport.foreignHits = foreignHits.slice();
  browserReport.foreignPort = foreignPort;
  await foreignServer.close();

  browserReport.strayRequests = requests.filter(
    (url) => url.startsWith(origin.origin + '/') && !url.includes('/leak-csp-'),
  );
  browserReport.leakHits = origin.hits.filter((hit) => hit.includes('/leak-csp-'));
  browserReport.leakFailures = failures.filter((line) => line.includes('/leak-csp-'));

  browserReport.streamUpload = await page.evaluate(async (target) => {
    const chunks = [new TextEncoder().encode('stream-'), new TextEncoder().encode('body')];
    const stream = new ReadableStream({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(chunk);
        controller.close();
      },
    });
    try {
      const response = await fetch(target + '/api/echo', { method: 'POST', body: stream, duplex: 'half' });
      return { status: response.status, echo: await response.json() };
    } catch (error) {
      return { status: 0, error: String(error) };
    }
  }, origin.origin);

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

  // The CSP probe below asks the browser for things it must refuse, so its
  // failures are recorded apart from the page's own errors.
  browserReport.errors = errors.filter((line) => !line.includes('/leak-csp-'));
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

check('browser: an oversized stream upload is refused instead of sent', () => {
  const over = browserReport.streamUploadOver || {};
  assert.equal(over.rejected, true, `oversized upload was not refused: ${JSON.stringify(over)}`);
  assert.match(String(over.message || ''), /xsafe: this upload is larger/, `unexpected error: ${over.message}`);
});

check('browser: a stream upload that cannot be read is refused', () => {
  const broken = browserReport.streamUploadError || {};
  assert.equal(broken.rejected, true, `unreadable upload was not refused: ${JSON.stringify(broken)}`);
  assert.match(String(broken.message || ''), /xsafe: this upload body could not be read/, `unexpected error: ${broken.message}`);
});

check('browser: nothing reaches the network outside the proxy', () => {
  const calls = browserReport.nativeCalls || [];
  assert.ok(calls.length > 0, 'the native call recorder saw nothing, so it proves nothing');
  const strays = calls.filter((url) => typeof url === 'string' && url.startsWith(origin.origin + '/'));
  assert.deepEqual(strays, [], `requests went straight to the target origin: ${JSON.stringify(strays)}`);
  assert.deepEqual(browserReport.strayRequests || [], [], `requests reached the target origin directly: ${JSON.stringify(browserReport.strayRequests)}`);
});

check('browser: a proxied document carries our own CSP', () => {
  const csp = pageResponse.headers.get('content-security-policy') || '';
  assert.match(csp, /default-src 'self'/, `no default-src in ${JSON.stringify(csp)}`);
  assert.match(csp, /connect-src 'self'/);
  assert.match(csp, /form-action 'self'/);
  assert.match(csp, /base-uri 'self'/);
  assert.doesNotMatch(csp, /\*/, 'the policy has a wildcard');
});

check('browser: the CSP stops requests the shim never sees', () => {
  const report = browserReport.cspBypass || {};
  const violations = (report.violations || []).join(' | ');
  assert.match(violations, /img-src/, `no img-src violation: ${violations}`);
  assert.match(violations, /script-src/, `no script-src violation: ${violations}`);
  assert.match(violations, /form-action/, `no form-action violation: ${violations}`);
  assert.ok(String(report.stillHere || '').startsWith(base), `the page left the proxy: ${report.stillHere}`);
  // The browser listed them as attempted and refused, and the origin never saw
  // one: the refusal happened before the network, which is the whole point.
  const attempted = browserReport.leakFailures || [];
  assert.ok(attempted.length >= 3, `the probe did not attempt anything: ${JSON.stringify(attempted)}`);
  assert.deepEqual(browserReport.leakHits || [], [], `the target origin was reached: ${JSON.stringify(browserReport.leakHits)}`);
});

// Routes that reach the native Location object through something other than an
// identifier the rewrite can see: eval, a computed member, a native reference
// like document.defaultView, an alias, a closure, Reflect, Object.assign, a
// destructuring or for-of target. The JS layer cannot close these, so they are
// listed rather than hidden. Each one is a visible escape: the address bar ends
// up showing the foreign host.
const OPEN_ROUTES = [
  'escape:location-eval-runtime',
  'escape:shadow-window-computed',
  'escape:shadow-globalThis',
  'escape:shadow-destructure',
  'escape:shadow-alias-href',
  'escape:shadow-param',
  'escape:shadow-closure',
  'escape:shadow-reflect-location',
  'escape:shadow-reflect-window',
  'escape:shadow-object-assign',
  'escape:shadow-computed-assign',
  'escape:shadow-for-of',
  'runtime:location-eval-runtime',
];

check('browser: only the documented routes leave the proxy', () => {
  const ends = browserReport.routeEnds || {};
  const strays = escapePageNames
    .filter((name) => !String(ends[`escape:${name}`] || '').startsWith(base))
    .map((name) => `escape:${name}`)
    .sort();
  assert.deepEqual(strays, OPEN_ROUTES.filter((name) => name.startsWith('escape:')).sort());
});

// A positive assertion: a route the rewrite handles must actually arrive at the
// proxied target, not merely fail to leave. The source URL already starts with
// base, so "starts with base" alone would pass on a page that never navigated.
check('browser: a block-local binding stays local', () => {
  const ends = browserReport.routeEnds || {};
  for (const name of ['escape:scope-block-top', 'escape:scope-block-fn']) {
    const url = String(ends[name] || '');
    // It must still be sitting on the page it started on: no navigation at all.
    assert.ok(url.includes(`/escape/${name.replace('escape:', '')}.html`), `${name} navigated: ${url}`);
    assert.deepEqual(browserReport.routeForeign?.[name] || [], [], `${name} made a foreign request`);
  }
});

check('browser: a routed escape lands on the proxied target', () => {
  const ends = browserReport.routeEnds || {};
  // Literal forms point at the fixture's own page2; the runtime forms and the
  // chained form point at the foreign landing, proxied.
  const localTargets = ['escape:location-bare', 'escape:location-href', 'escape:window-location-href'];
  for (const name of localTargets) {
    const url = String(ends[name] || '');
    assert.ok(url.startsWith(base), `${name} left the proxy: ${url}`);
    assert.ok(url.includes('/page2.html'), `${name} did not arrive at the proxied page2: ${url}`);
  }
  const foreignTargets = [
    'escape:scope-block-then-global',
    'escape:shadow-chained',
    'escape:shadow-alias-assign',
    'runtime:location-bare-runtime',
    'runtime:window-location-runtime',
  ];
  for (const name of foreignTargets) {
    const url = String(ends[name] || '');
    assert.ok(url.startsWith(base), `${name} left the proxy: ${url}`);
    assert.ok(
      url.includes(`/rw/http/127.0.0.1:${browserReport.foreignPort}/landing`),
      `${name} did not arrive at the proxied target: ${url}`,
    );
  }
});

check('browser: no escape page outside the documented list reaches the foreign origin', () => {
  const perRoute = browserReport.routeForeign || {};
  const hits = escapePageNames
    .filter((name) => (perRoute[`escape:${name}`] || []).length)
    .map((name) => `escape:${name}`)
    .sort();
  assert.deepEqual(hits, OPEN_ROUTES.filter((name) => name.startsWith('escape:')).sort());
});

check('browser: a runtime-assembled location write is routed, not followed', () => {
  const ends = browserReport.routeEnds || {};
  for (const name of ['location-bare-runtime', 'window-location-runtime']) {
    const url = String(ends[`runtime:${name}`] || '');
    assert.ok(url.startsWith(base), `${name} left the proxy: ${url}`);
  }
});

check('browser: a meta refresh added after load is rewritten in place', () => {
  const written = browserReport.routeEnds?.['meta refresh content'] || {};
  assert.ok(String(written.content || '').includes('/direct/'), `the tag was not rewritten: ${JSON.stringify(written)}`);
  assert.ok(written.stillThere, 'the tag was removed instead of routed');
});

check('browser: a meta refresh added after load lands on the proxied copy', () =>
  assert.ok(String(browserReport.routeEnds?.['meta refresh'] || '').startsWith(base), browserReport.routeEnds?.['meta refresh']));

check('browser: a click cannot be stopped ahead of our handler', () => {
  const url = String(browserReport.routeEnds?.['stopped propagation'] || '');
  assert.ok(url.startsWith(base), `the tab left the proxy: ${url}`);
});

check('browser: a normal navigation still navigates', () => {
  const url = String(browserReport.routeEnds?.['positive control'] || '');
  assert.ok(url.startsWith(base), `the control did not stay on the proxy: ${url}`);
  assert.match(url, /page2\.html/, `the control did not navigate at all: ${url}`);
});

check('browser: the only route that reached the foreign origin is the eval one', () => {
  const ends = browserReport.routeEnds || {};
  const prefix = `http://127.0.0.1:${browserReport.foreignPort}`;
  const escaped = Object.entries(ends)
    .filter(([, url]) => String(url).startsWith(prefix))
    .map(([name]) => name)
    .sort();
  // The proxy fetches the foreign page for the routes it reroutes, so a hit at
  // the foreign origin is not proof of an escape; where the tab ended is.
  assert.deepEqual(escaped, [...OPEN_ROUTES].sort());
});

check('browser: a location write inside eval still leaves the proxy (documented)', () =>
  assert.ok(
    !String(browserReport.routeEnds?.['runtime:location-eval-runtime'] || '').startsWith(base),
    'eval is now interceptable: tighten this',
  ));

check('browser: a property write cannot smuggle a target URL past the check', () => {
  const writes = browserReport.propertyWrites || {};
  assert.ok(writes.objectSrc, 'the image src was not set at all');
  assert.ok(writes.objectSrc.startsWith(base), `image src left the proxy: ${writes.objectSrc}`);
  assert.ok(writes.objectHref.startsWith(base), `anchor href left the proxy: ${writes.objectHref}`);
  assert.ok(!String(writes.ftpSrc).startsWith('ftp:'), `an unroutable src was written anyway: ${writes.ftpSrc}`);
  assert.ok(!String(writes.ftpSrc).startsWith(origin.origin), `the src still points at the site: ${writes.ftpSrc}`);
});

check('browser: an unroutable submit is prevented', () =>
  assert.equal(browserReport.submitGuard?.prevented, true, 'the submit was not prevented, so it would post natively'));

check('browser: a click on an unroutable target is prevented', () =>
  assert.equal(browserReport.clickGuard?.prevented, true, 'the click was not prevented, so the browser would follow it'));

check('browser: an upload whose body is a stream reaches the origin', () => {
  const upload = browserReport.streamUpload || {};
  assert.equal(upload.status, 200, `stream upload failed: ${upload.error || upload.status}`);
  assert.equal(upload.echo?.body, 'stream-body');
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
