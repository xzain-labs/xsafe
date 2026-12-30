import http from 'node:http';
import fs from 'node:fs';

/**
 * Load real sites through the server-side engine in a real browser.
 *
 * Usage: node tests/rw/live.mjs https://example.com/ https://en.wikipedia.org/wiki/Proxy_server
 *
 * For each URL it reports the page title, what visibly rendered, every request
 * that failed, and writes a screenshot. Nothing here is a claim about a site
 * working; it is the record of what the browser showed.
 */

process.env.XSAFE_DATA_DIR = '/tmp/xsafe-rw-live';
process.env.XSAFE_CONFIGS_DIR = '/tmp/xsafe-rw-live-configs';

const urls = process.argv.slice(2);
if (!urls.length) {
  console.error('give me at least one URL');
  process.exit(2);
}

fs.rmSync('/tmp/xsafe-rw-live', { recursive: true, force: true });
const { createWorkerApp } = await import('../../src/worker.js');
const { SessionStore } = await import('../../src/store.js');
const { createRewriteWsHandler } = await import('../../src/rw/ws.js');

const store = await new SessionStore({ dir: '/tmp/xsafe-rw-live', config: 'direct' }).load();
const session = store.create({ label: 'live' });
const app = createWorkerApp({ configId: 'direct', store, base: '/direct', internalToken: '' });
const server = http.createServer((req, res) => app(req, res));
const handleWs = createRewriteWsHandler({ base: '/direct', store });
server.on('upgrade', (req, socket, head) => {
  if (!handleWs(req, socket, head)) socket.destroy();
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;

function proxyPath(target) {
  const url = new URL(target);
  return `http://127.0.0.1:${port}/direct/${session.hash}/rw/${url.protocol.slice(0, -1)}/${url.host}${url.pathname}${url.search}`;
}

const { default: puppeteer } = await import('puppeteer-core');
const browser = await puppeteer.launch({
  executablePath: '/usr/bin/google-chrome',
  headless: true,
  args: ['--no-sandbox', '--disable-dev-shm-usage', '--autoplay-policy=no-user-gesture-required', '--mute-audio'],
});

const report = [];
for (const target of urls) {
  const page = await browser.newPage();
  await page.setViewport({ width: 1280, height: 800 });
  const failed = [];
  const errors = [];
  const requests = [];
  const bad = [];
  page.on('request', (req) => requests.push(req.url()));
  page.on('requestfailed', (req) => failed.push(`${req.url()} :: ${req.failure()?.errorText}`));
  page.on('pageerror', (err) => errors.push(String(err).slice(0, 300)));
  page.on('response', (res) => {
    if (res.status() >= 400) bad.push(`${res.status()} ${res.url().slice(0, 220)}`);
  });
  page.on('console', (msg) => {
    if (msg.type() === 'error') errors.push(`console: ${msg.text().slice(0, 200)}`);
  });

  const started = Date.now();
  const entry = { target, proxy: proxyPath(target) };
  try {
    const response = await page.goto(entry.proxy, { waitUntil: 'domcontentloaded', timeout: 45000 });
    entry.status = response?.status();
    entry.contentType = response?.headers()['content-type'];
    await new Promise((resolve) => setTimeout(resolve, 4000));
    entry.title = await page.title();
    entry.url = page.url();
    entry.text = await page.evaluate(() => {
      const body = document.body;
      const visible = body ? body.innerText || '' : '';
      return {
        chars: visible.length,
        head: visible.replace(/\s+/g, ' ').slice(0, 220),
        elements: document.querySelectorAll('*').length,
        images: document.querySelectorAll('img').length,
        imagesLoaded: [...document.querySelectorAll('img')].filter((img) => img.complete && img.naturalWidth > 0).length,
        stylesheets: document.styleSheets.length,
        scripts: document.scripts.length,
        videos: document.querySelectorAll('video').length,
        forms: document.querySelectorAll('form').length,
        video: (() => {
          const v = document.querySelector('video');
          if (!v) return null;
          return {
            src: (v.currentSrc || v.src || '').slice(0, 200),
            readyState: v.readyState,
            duration: Number.isFinite(v.duration) ? v.duration : null,
            error: v.error ? v.error.code + ':' + (v.error.message || '') : '',
            paused: v.paused,
            time: v.currentTime,
          };
        })(),
      };
    });
    const shot = `/tmp/rw-live-${new URL(target).host.replace(/[^a-z0-9.-]/gi, '_')}.png`;
    await page.screenshot({ path: shot, fullPage: false });
    entry.screenshot = shot;
  } catch (err) {
    entry.error = err.message;
  }
  entry.ms = Date.now() - started;
  entry.requests = requests.length;
  entry.failed = failed.slice(0, 12);
  entry.failedCount = failed.length;
  entry.badResponses = bad.slice(0, 12);
  entry.badCount = bad.length;
  entry.errors = errors.slice(0, 8);
  report.push(entry);
  await page.close();
}

await browser.close();
server.close();
await store.close();

console.log(JSON.stringify(report, null, 2));
fs.writeFileSync('/tmp/rw-live-report.json', JSON.stringify(report, null, 2));
