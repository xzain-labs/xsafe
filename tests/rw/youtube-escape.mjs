import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';

/**
 * Does the real YouTube watch page keep the top document on our origin?
 *
 * This is an observation tool, not a pass/fail test: on a datacenter IP YouTube
 * gates the player, so what it proves is only whether the document stays ours
 * while the real page boots — which is the question that matters, because a page
 * that leaves is no longer proxied and nothing on it says anything about the
 * engine.
 *
 * If it leaves, the report names what navigated: the CDP initiator stack of the
 * document request, plus every main-frame navigation and when it happened.
 *
 * Run: node tests/rw/youtube-escape.mjs [targetUrl] [--seconds 30]
 */

function flag(name, fallback = '') {
  const index = process.argv.indexOf(`--${name}`);
  if (index === -1) return fallback;
  const value = process.argv[index + 1];
  return value && !value.startsWith('--') ? value : fallback;
}

const positional = process.argv.slice(2).filter((value, index, all) => !value.startsWith('--') && !String(all[index - 1] || '').startsWith('--'));
const target = flag('url', positional[0] || 'https://www.youtube.com/watch?v=jNQXAC9IVRw');
const seconds = Number(flag('seconds', '40')) || 40;
const externalBase = flag('base', '').replace(/\/+$/, '');
const externalSession = flag('session', '');
const chromePath = flag('chrome', '');

function findChrome() {
  if (chromePath) return chromePath;
  const candidates = ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'];
  for (const candidate of candidates) {
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      /* try the next one */
    }
  }
  return '';
}

let puppeteer;
try {
  ({ default: puppeteer } = await import('puppeteer-core'));
} catch (error) {
  console.error('puppeteer-core is missing. Run: npm install');
  process.exit(2);
}

const chrome = findChrome();
if (!chrome) {
  console.error('No Chrome found. Pass one with --chrome /path/to/google-chrome');
  process.exit(2);
}

const dataDir = '/tmp/xsafe-rw-youtube';
let router = null;
let port = 0;
let hash = '';
let ourPrefix = '';
const routerLog = [];
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

if (externalBase) {
  // Against a stack that is already running: no spawn, no session created.
  if (!externalSession) {
    console.error('--base needs --session <hash> (the session hash in the URL you already use).');
    process.exit(2);
  }
  const base = new URL(externalBase);
  port = Number(base.port || (base.protocol === 'https:' ? 443 : 80));
  hash = externalSession;
  ourPrefix = `${externalBase}/direct/${hash}/rw/`;
} else {
fs.rmSync(dataDir, { recursive: true, force: true });
fs.mkdirSync(`${dataDir}-configs`, { recursive: true });

port = await new Promise((resolve) => {
  const probe = net.createServer();
  probe.listen(0, '127.0.0.1', () => {
    const { port: free } = probe.address();
    probe.close(() => resolve(free));
  });
});

router = spawn('node', ['src/index.js'], {
  cwd: new URL('../..', import.meta.url).pathname,
  env: {
    ...process.env,
    PORT: String(port),
    XSAFE_DATA_DIR: dataDir,
    XSAFE_CONFIGS_DIR: `${dataDir}-configs`,
    XSAFE_DEFAULT_CONFIG: 'direct',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
router.stdout.on('data', (chunk) => routerLog.push(chunk.toString()));
router.stderr.on('data', (chunk) => routerLog.push(chunk.toString()));

let up = false;
for (let i = 0; i < 300; i += 1) {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/health`);
    if (response.ok) {
      up = true;
      break;
    }
  } catch {
    /* not up yet */
  }
  await wait(400);
}

if (!up) {
  console.error('router did not start:', routerLog.join('').slice(-1200));
  router.kill();
  process.exit(1);
}

const token = fs.readFileSync(`${dataDir}/.admin-token`, 'utf8').trim();
const created = await fetch(`http://127.0.0.1:${port}/api/sessions`, {
  method: 'POST',
  headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
  body: JSON.stringify({ config: 'direct' }),
});
hash = (await created.json()).session.hash;
ourPrefix = `http://127.0.0.1:${port}/direct/${hash}/rw/`;
}

const url = new URL(target);
const originBase = externalBase || `http://127.0.0.1:${port}`;
const startUrl = `${originBase}/direct/${hash}/rw/${url.protocol.slice(0, -1)}/${url.host}${url.pathname}${url.search}`;

const browser = await puppeteer.launch({
  executablePath: chrome,
  headless: true,
  args: ['--no-sandbox', '--disable-dev-shm-usage', '--mute-audio', '--autoplay-policy=no-user-gesture-required'],
});
const page = await browser.newPage();
await page.setViewport({ width: 1280, height: 800 });

const started = Date.now();
const timeline = [];
const navigations = [];
const documentRequests = [];
const consoleErrors = [];

const client = await page.createCDPSession();
await client.send('Network.enable');
await client.send('Page.enable');

client.on('Network.requestWillBeSent', (event) => {
  if (event.type !== 'Document') return;
  const stack = event.initiator?.stack?.callFrames || [];
  documentRequests.push({
    at: Date.now() - started,
    url: String(event.request.url).slice(0, 160),
    type: event.initiator?.type || '',
    stack: stack.slice(0, 6).map((frame) => ({
      fn: frame.functionName || '(anonymous)',
      url: String(frame.url || '').slice(0, 140),
      line: frame.lineNumber,
      col: frame.columnNumber,
    })),
  });
});

client.on('Page.frameNavigated', (event) => {
  if (event.frame.parentId) return; // main frame only
  navigations.push({ at: Date.now() - started, url: String(event.frame.url).slice(0, 160) });
});

page.on('console', (msg) => {
  if (msg.type() === 'error') consoleErrors.push(msg.text().slice(0, 140));
});
page.on('pageerror', (err) => consoleErrors.push(`pageerror: ${String(err).slice(0, 160)}`));

await page.goto(startUrl, { waitUntil: 'domcontentloaded', timeout: 60000 });

// Sample what the document is doing, and whether it is still ours, over time.
const samples = [];
for (let elapsed = 0; elapsed < seconds; elapsed += 3) {
  await wait(3000);
  let state;
  try {
    state = await page.evaluate(() => ({
      url: location.href,
      title: document.title,
      elements: document.querySelectorAll('*').length,
      player: Boolean(document.querySelector('#movie_player, .html5-video-player, video')),
      videoReadyState: document.querySelector('video')?.readyState ?? null,
      xsafe: Boolean(window.__xsafe),
    }));
  } catch (error) {
    state = { error: error.message };
  }
  samples.push({ at: Date.now() - started, ...state });
  timeline.push(`t+${Math.round((Date.now() - started) / 1000)}s ${String(state.url || state.error).slice(0, 110)}`);
}

await page.screenshot({ path: '/tmp/rw-youtube-escape.png' });
await browser.close();
if (router) router.kill();

const last = samples[samples.length - 1] || {};
const stayed = samples.every((sample) => String(sample.url || '').startsWith(ourPrefix));
const escapedAt = samples.find((sample) => !String(sample.url || '').startsWith(ourPrefix));

// The two lines to look for, printed before the detail.
console.log(`RESULT: ${stayed ? 'stayed' : 'ESCAPED'} (${Math.round((samples[samples.length - 1]?.at || 0) / 1000)}s observed)`);
if (!stayed) console.log(`ESCAPED AT t+${Math.round((escapedAt?.at || 0) / 1000)}s -> ${escapedAt?.url || ''}`);
for (const navigation of navigations) console.log(`NAVIGATION: t+${Math.round(navigation.at / 1000)}s ${navigation.url}`);
for (const request of documentRequests) {
  for (const frame of request.stack) console.log(`NAVIGATED BY: ${frame.fn} at ${frame.url}:${frame.line}:${frame.col}`);
}
console.log(`FINAL: title=${JSON.stringify(last.title || '')} elements=${last.elements ?? '?'} player=${last.player ?? '?'} videoReadyState=${last.videoReadyState ?? '?'}`);
console.log(`SCREENSHOT: /tmp/rw-youtube-escape.png`);
console.log('---');

console.log(
  JSON.stringify(
    {
      target,
      startUrl,
      stayed,
      stayedForSeconds: Math.round((samples[samples.length - 1]?.at || 0) / 1000),
      escapedAt,
      finalTitle: last.title,
      finalElements: last.elements,
      playerPresent: last.player,
      videoReadyState: last.videoReadyState,
      shimPresent: last.xsafe,
      timeline,
      navigations,
      documentRequests: documentRequests.slice(0, 6),
      consoleErrors: consoleErrors.slice(0, 8),
      screenshot: '/tmp/rw-youtube-escape.png',
    },
    null,
    2,
  ),
);
process.exit(0);
