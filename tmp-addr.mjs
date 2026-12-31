import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
process.env.XSAFE_DATA_DIR = '/tmp/xsafe-addr';
process.env.XSAFE_CONFIGS_DIR = '/tmp/xsafe-addr-c';
fs.rmSync('/tmp/xsafe-addr', { recursive: true, force: true });
const yt = fs.readFileSync('/tmp/yt.html', 'utf8');

// A local origin that serves the real YouTube watch page bytes for any path.
const origin = http.createServer((req, res) => {
  if (req.url.startsWith('/watch')) {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    return res.end(yt);
  }
  res.writeHead(404); res.end('no');
});
await new Promise((r) => origin.listen(0, '127.0.0.1', r));
const originPort = origin.address().port;

const { createWorkerApp } = await import('./src/worker.js');
const { SessionStore } = await import('./src/store.js');
const store = await new SessionStore({ dir: '/tmp/xsafe-addr', config: 'direct' }).load();
const session = store.create({});
const app = createWorkerApp({ configId: 'direct', store, base: '/direct', internalToken: '' });
const server = http.createServer((req, res) => app(req, res));
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const port = server.address().port;

const pageUrl = `http://127.0.0.1:${port}/direct/${session.hash}/rw/http/127.0.0.1:${originPort}/watch?v=jNQXAC9IVRw`;

const { default: puppeteer } = await import('puppeteer-core');
const browser = await puppeteer.launch({ executablePath: '/usr/bin/google-chrome', headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
const page = await browser.newPage();
const writes = [];
await page.evaluateOnNewDocument(() => {
  window.__writes = [];
  for (const name of ['pushState', 'replaceState']) {
    const real = history[name];
    history[name] = function (state, title, url) {
      try {
        window.__writes.push({ name, url: String(url), stack: String(new Error().stack).split('\n').slice(1, 6).join(' | ') });
      } catch (e) { /* ignore */ }
      return real.apply(history, arguments);
    };
  }
});
const pageErrors = [];
page.on('pageerror', (e) => pageErrors.push(String(e).slice(0, 200)));
const navs = [];
page.on('framenavigated', (f) => { if (f === page.mainFrame()) navs.push(f.url()); });
try {
  await page.goto(pageUrl, { waitUntil: 'domcontentloaded', timeout: 45000 });
} catch (e) { console.log('goto error', e.message); }
await new Promise((r) => setTimeout(r, 15000));
let out = { href: 'detached', writes: [] };
try {
  out = await page.evaluate(() => ({ href: location.href, writes: window.__writes || [], installed: !!window.__xsafeInstalled, shimmed: typeof window.__xsafe !== 'undefined', errors: window.__errs || [] }));
} catch (e) { console.log('evaluate failed:', e.message.slice(0, 120)); }
console.log('FINAL', out.href, 'installed', out.installed, 'shimmed', out.shimmed);
console.log('PAGEERRORS', JSON.stringify(pageErrors.slice(0, 6), null, 1));
console.log('NAVS', JSON.stringify(navs, null, 1));
console.log('WRITES', JSON.stringify(out.writes.slice(0, 12), null, 1));
await browser.close(); server.close(); origin.close(); await store.close(); process.exit(0);
