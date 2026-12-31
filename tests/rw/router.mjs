import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';

import { startOrigin } from './origin.mjs';

/**
 * Router-level check of the server-side engine.
 *
 * The app harness (`e2e.mjs`) mounts the worker app directly, which is the right
 * way to test the engine but the wrong way to test middleware *order*: the
 * router has its own middleware in front of that app, and an ordering mistake
 * there is invisible to the app harness. That is exactly how a redirect loop on
 * every stylesheet reached a real deployment while every test was green.
 *
 * So this loads a page through the real router, in a real browser, with a
 * referer on every subresource, and requires that nothing in the load answers
 * 4xx or 5xx and that the stylesheets actually applied.
 *
 * Run: node tests/rw/router.mjs
 */

const dataDir = '/tmp/xsafe-rw-router';
const configsDir = '/tmp/xsafe-rw-router-configs';
fs.rmSync(dataDir, { recursive: true, force: true });
fs.mkdirSync(configsDir, { recursive: true });

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.on('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const port = await freePort();
const origin = await startOrigin();

const server = spawn('node', ['src/index.js'], {
  cwd: new URL('../..', import.meta.url).pathname,
  env: {
    ...process.env,
    PORT: String(port),
    XSAFE_DATA_DIR: dataDir,
    XSAFE_CONFIGS_DIR: configsDir,
    XSAFE_DEFAULT_CONFIG: 'direct',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
const serverLog = [];
server.stdout.on('data', (chunk) => serverLog.push(chunk.toString()));
server.stderr.on('data', (chunk) => serverLog.push(chunk.toString()));

async function waitForHealth(timeoutMs = 90000) {
  const started = Date.now();
  for (;;) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/health`);
      if (response.ok) return true;
    } catch {
      /* not listening yet */
    }
    if (Date.now() - started > timeoutMs) throw new Error(`router did not start: ${serverLog.join('').slice(-1000)}`);
    await wait(400);
  }
}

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

try {
  await waitForHealth();
  const token = fs.readFileSync(`${dataDir}/.admin-token`, 'utf8').trim();
  const created = await fetch(`http://127.0.0.1:${port}/api/sessions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ config: 'direct' }),
  });
  const hash = (await created.json()).session.hash;
  const pageUrl = `http://127.0.0.1:${port}/direct/${hash}/rw/http/127.0.0.1:${origin.port}/index.html`;

  // The stylesheet on its own, with the page as referer: this is the request the
  // router used to answer with an endless 302 chain.
  const cssUrl = `http://127.0.0.1:${port}/direct/${hash}/rw/http/127.0.0.1:${origin.port}/style.css`;
  const cssWithReferer = await fetch(cssUrl, { redirect: 'manual', headers: { referer: pageUrl } });
  check('a stylesheet requested with a referer is served, not redirected', () => {
    assert.equal(cssWithReferer.status, 200);
    assert.match(String(cssWithReferer.headers.get('content-type')), /^text\/css/);
  });

  // A root-relative navigation the site's own script builds (`/watch?v=...`)
  // arrives at our root with a proxied page as referer. It has to land back
  // inside that session's rw space, not at our root and not double-prefixed.
  const rootRelative = `http://127.0.0.1:${port}/watch?v=jNQXAC9IVRw`;
  const redirected = await fetch(rootRelative, { redirect: 'manual', headers: { referer: pageUrl } });
  check('a root-relative navigation with a proxied referer lands inside the rw space', () => {
    assert.equal(redirected.status, 302);
    const location = String(redirected.headers.get('location'));
    assert.match(location, new RegExp(`^/direct/${hash}/rw/http/127\\.0\\.0\\.1:${origin.port}/watch\\?v=jNQXAC9IVRw$`));
    assert.equal(location.includes('/rw/http/127.0.0.1:' + origin.port + '/direct/'), false);
  });

  const unrooted = await fetch(rootRelative, { redirect: 'manual' });
  check('the same path with no proxied referer is not redirected', () => {
    assert.notEqual(unrooted.status, 302);
  });

  // The shape a target without a scheme used to produce: /rw/<host>/<path>.
  // The host must not be read as the scheme, so the engine has to serve it
  // (as https) rather than answer "Not a proxied URL".
  const schemeLess = await fetch(`http://127.0.0.1:${port}/direct/${hash}/rw/127.0.0.1:1/index.html`, {
    redirect: 'manual',
  });
  const schemeLessBody = await schemeLess.text();
  check('a proxied path with no scheme segment is not answered as an unproxied URL', () => {
    assert.equal(schemeLessBody.includes('Not a proxied URL'), false);
    assert.notEqual(schemeLess.status, 404);
  });

  // A bare shortcut path, or a link opened in a new tab, carries no referer.
  // The cookie the engine sets on every proxied document says whose it is.
  const nav = { redirect: 'manual', headers: { accept: 'text/html', 'sec-fetch-mode': 'navigate' } };
  const bare = await fetch(`http://127.0.0.1:${port}/google.com`, {
    ...nav,
    headers: { ...nav.headers, cookie: `xsafe_session=direct/${hash}` },
  });
  check('a bare shortcut path with a session cookie lands inside the rw space', () => {
    assert.equal(bare.status, 302);
    assert.equal(String(bare.headers.get('location')), `/direct/${hash}/rw/https/google.com`);
  });

  const bareWithQuery = await fetch(`http://127.0.0.1:${port}/google.com/search?q=x`, {
    ...nav,
    headers: { ...nav.headers, cookie: `xsafe_session=direct/${hash}` },
  });
  check('a bare shortcut path keeps its path and query', () => {
    assert.equal(bareWithQuery.status, 302);
    assert.equal(String(bareWithQuery.headers.get('location')), `/direct/${hash}/rw/https/google.com/search?q=x`);
  });

  // No cookie: the bare path is still a way in, so a session is minted for it.
  const bareNoCookie = await fetch(`http://127.0.0.1:${port}/google.com`, nav);
  check('a bare path with no session cookie mints one and lands in its rw space', () => {
    assert.equal(bareNoCookie.status, 302);
    assert.match(String(bareNoCookie.headers.get('location') || ''), /^\/direct\/[a-z0-9]{20,64}\/rw\/https\/google\.com$/);
  });

  // The general case: any path of ours that carries a session belongs to that
  // session's site, whatever shape the path has. /results is not host-shaped.
  const results = await fetch(`http://127.0.0.1:${port}/results?search_query=x&pbjreload=102`, {
    redirect: 'manual',
    headers: { accept: 'text/html', 'sec-fetch-mode': 'navigate', cookie: `xsafe_session=direct/${hash}; xsafe_site=https://www.youtube.com` },
  });
  check('a non-host-shaped path with a session and site cookie lands in the rw space', () => {
    assert.equal(results.status, 302);
    assert.equal(
      String(results.headers.get('location')),
      `/direct/${hash}/rw/https/www.youtube.com/results?search_query=x&pbjreload=102`,
    );
  });

  const resultsNoCookies = await fetch(`http://127.0.0.1:${port}/results?search_query=x`, {
    redirect: 'manual',
    headers: { accept: 'text/html', 'sec-fetch-mode': 'navigate' },
  });
  check('a non-host-shaped path with no session and no site is not redirected', () => {
    assert.notEqual(resultsNoCookies.status, 302);
  });

  // An asset that happens to look like a host path is not a navigation.
  const asset = await fetch(`http://127.0.0.1:${port}/stray.png`, { redirect: 'manual', headers: { accept: 'image/png' } });
  check('an asset request is not redirected', () => assert.notEqual(asset.status, 302));

  // The shape the whole app uses: a host where a session would sit.
  const minted = await fetch(`http://127.0.0.1:${port}/direct/google.com`, nav);
  const mintedLocation = String(minted.headers.get('location') || '');
  check('a host after the config mints a session and lands in its rw space', () => {
    assert.equal(minted.status, 302);
    assert.match(mintedLocation, /^\/direct\/[a-z0-9]{20,64}\/rw\/https\/google\.com$/);
  });

  const mintedWithPath = await fetch(`http://127.0.0.1:${port}/direct/google.com/search?q=x`, nav);
  check('a minted session keeps the host as typed and the path and query', () => {
    assert.equal(mintedWithPath.status, 302);
    assert.match(String(mintedWithPath.headers.get('location') || ''), /\/rw\/https\/google\.com\/search\?q=x$/);
  });

  const mintedAsset = await fetch(`http://127.0.0.1:${port}/direct/google.com`, {
    redirect: 'manual',
    headers: { accept: 'image/png', 'sec-fetch-mode': 'no-cors' },
  });
  check('a host after the config does not mint for an asset request', () => assert.notEqual(mintedAsset.status, 302));

  // An existing session is used, not replaced.
  const existing = await fetch(`http://127.0.0.1:${port}/direct/${hash}`, nav);
  check('an existing session path is left to the app', () => assert.notEqual(existing.status, 302));

  // The session's own endpoints are the app's, not the site's: the shim fetches
  // _cookies on every load and the fallback used to re-prefix it.
  const cookies = await fetch(`http://127.0.0.1:${port}/direct/${hash}/_cookies?url=x`, {
    redirect: 'manual',
    headers: { referer: pageUrl },
  });
  check('a session endpoint requested with a proxied referer is not redirected', () => {
    assert.notEqual(cookies.status, 302);
  });

  const { default: puppeteer } = await import('puppeteer-core');
  const browser = await puppeteer.launch({
    executablePath: '/usr/bin/google-chrome',
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  });
  const page = await browser.newPage();
  const responses = [];
  const failed = [];
  page.on('response', (response) => {
    responses.push({ status: response.status(), url: response.url(), type: response.headers()['content-type'] || '' });
  });
  page.on('requestfailed', (request) => failed.push(`${request.url().slice(0, 140)} :: ${request.failure()?.errorText}`));
  await page.goto(pageUrl, { waitUntil: 'networkidle2', timeout: 60000 });
  await wait(1200);

  const rendered = await page.evaluate(() => {
    const sheet = [...document.styleSheets].find((entry) => (entry.href || '').includes('style.css'));
    let rules = null;
    try {
      rules = sheet && sheet.cssRules ? sheet.cssRules.length : null;
    } catch (error) {
      rules = 'blocked';
    }
    const styled = document.getElementById('styled');
    return {
      styleSheets: document.styleSheets.length,
      styleRules: rules,
      styledBackground: styled ? getComputedStyle(styled).backgroundImage : '',
      title: document.title,
      heading: document.getElementById('heading')?.textContent || '',
    };
  });
  await browser.close();

  // The browser asks our own origin for a favicon; that is the router's own
  // 404 and nothing to do with the engine.
  const bad = responses.filter((entry) => entry.status >= 400 && !entry.url.endsWith('/favicon.ico'));
  check('no response in the whole load is 4xx or 5xx', () => assert.deepEqual(bad.slice(0, 6), []));
  check('no request failed', () => assert.deepEqual(failed.slice(0, 6), []));
  check('the stylesheet applied', () => assert.ok(rendered.styleRules > 0, `rules: ${rendered.styleRules}`));
  check('inline style resolved through the engine', () => assert.match(rendered.styledBackground, /dot\.png/));
  check('the page rendered its own content', () => {
    assert.equal(rendered.title, 'rw test origin');
    assert.equal(rendered.heading, 'rw test origin');
  });
  check('no redirect chain in the load', () => assert.equal(responses.filter((entry) => entry.status >= 300 && entry.status < 400).length, 0));
} finally {
  server.kill();
  await origin.close();
}

const failures = results.filter((entry) => !entry.ok);
console.log(`\n${results.length - failures.length}/${results.length} router checks passed`);
if (failures.length) process.exit(1);
process.exit(0);
