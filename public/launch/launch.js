/* xsafe session launcher: registers the session's service worker, wires the
   Wisp transport, and keeps the address bar and history in sync. */

const boot = window.__XSAFE__ || {};
const { base, session, prefix } = boot;

const frame = document.getElementById('frame');
const form = document.getElementById('address-form');
const input = document.getElementById('address');
const statusDot = document.getElementById('status');
const splash = document.getElementById('splash');
const splashTitle = splash?.querySelector('.splash-title');
const splashNote = document.getElementById('splash-note');
const reloadButton = document.getElementById('reload');
const backButton = document.getElementById('back');

const wispUrl = `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}${base}/${session}/wisp/`;
const transportUrl = `${base}/${session}/epoxy/index.mjs`;

let connection = null;
let lastReported = '';
let lastAddress = '';

function setStatus(state, text) {
  if (statusDot) {
    statusDot.classList.remove('ready', 'error');
    if (state) statusDot.classList.add(state);
    if (text) statusDot.title = text;
  }
}

function fail(message) {
  setStatus('error', message);
  if (splash) splash.hidden = false;
  if (splashTitle) splashTitle.textContent = 'This session could not start';
  if (splashNote) splashNote.textContent = message;
}

function normaliseTarget(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  if (/^https?:\/\//i.test(raw)) return raw;
  if (/^[a-z0-9-]+(\.[a-z0-9-]+)+(:\d+)?(\/.*)?$/i.test(raw)) return `https://${raw}`;
  if (/^localhost(:\d+)?(\/.*)?$/i.test(raw)) return `http://${raw}`;
  return `https://duckduckgo.com/?q=${encodeURIComponent(raw)}`;
}

function pretty(url) {
  return url.replace(/^https?:\/\//, '');
}

function report(url) {
  if (!url || url === lastReported) return;
  lastReported = url;
  try {
    const body = new Blob([JSON.stringify({ url })], { type: 'application/json' });
    navigator.sendBeacon(`${base}/${session}/_history`, body);
  } catch {
    /* history is best effort */
  }
}

async function getConnection() {
  if (connection) return connection;
  let Ctor = window.BareMux?.BareMuxConnection;
  if (!Ctor) {
    const module = await import(`${base}/${session}/baremux/index.mjs`).catch(() => null);
    Ctor = module?.BareMuxConnection;
  }
  if (!Ctor) throw new Error('the transport library did not load');
  connection = new Ctor(`${base}/${session}/baremux/worker.js`);
  return connection;
}

async function ensureWorker() {
  if (!('serviceWorker' in navigator)) throw new Error('this browser has no service workers');
  if (location.protocol !== 'https:' && !['localhost', '127.0.0.1'].includes(location.hostname)) {
    throw new Error('service workers need https; put xsafe behind a domain or use localhost');
  }
  const registration = await navigator.serviceWorker.register(`${base}/${session}/uv/sw.js`, {
    scope: `${base}/${session}/`,
    updateViaCache: 'none',
  });
  // A new build must not wait for every tab to close: ask for an update and
  // push a waiting worker through.
  await registration.update().catch(() => {});
  if (registration.waiting) registration.waiting.postMessage('xsafe-skip-waiting');
  await navigator.serviceWorker.ready;
}

async function ensureTransport() {
  const conn = await getConnection();
  const current = await conn.getTransport().catch(() => null);
  if (current !== transportUrl) {
    await conn.setTransport(transportUrl, [{ wisp: wispUrl }]);
  }
}

/**
 * A proxied document is same-origin, so the launcher can look inside it. Keep
 * the splash up until the page has styles of its own, which stops a slow site
 * from showing as raw unstyled markup while its CSS is still arriving.
 */
function waitForStyledDocument(host) {
  if (!splash) return;
  splash.hidden = false;
  if (splashTitle) splashTitle.textContent = `Loading ${host}`;
  if (splashNote) splashNote.textContent = 'waiting for the page to bring its styles';

  const started = Date.now();
  const timer = setInterval(() => {
    let done = false;
    try {
      const doc = frame.contentDocument;
      if (doc) {
        const hasStyles = doc.styleSheets.length > 0;
        const settled = doc.readyState === 'complete';
        const noStylesExpected = !doc.querySelector('link[rel=stylesheet], style');
        done = hasStyles || (settled && noStylesExpected);
      }
    } catch {
      done = true; // not same-origin after all: stop waiting rather than hang
    }
    if (done || Date.now() - started > 15000) {
      clearInterval(timer);
      if (splash) splash.hidden = true;
    }
  }, 200);
}

function navigate(value) {
  const url = normaliseTarget(value);
  if (!url) return;
  if (!window.__uv$config) {
    fail('the proxy config did not load');
    return;
  }
  waitForStyledDocument(url.replace(/^https?:\/\//, '').split('/')[0]);
  frame.src = prefix + window.__uv$config.encodeUrl(url);
  input.value = pretty(url);
  lastAddress = url;
  report(url);
}

function syncFromFrame() {
  let href;
  try {
    href = frame.contentWindow.location.href;
  } catch {
    return;
  }
  if (!href || !href.startsWith(location.origin + prefix)) return;
  const encoded = href.slice((location.origin + prefix).length).split('#')[0];
  let decoded;
  try {
    decoded = window.__uv$config.decodeUrl(encoded);
  } catch {
    return;
  }
  if (!decoded || decoded === lastAddress) return;
  lastAddress = decoded;
  input.value = pretty(decoded);
  try {
    history.replaceState(null, '', `${base}/${session}/${pretty(decoded)}`);
  } catch {
    /* replaceState can fail on very long URLs; the page still works */
  }
  report(decoded);
}

form?.addEventListener('submit', (event) => {
  event.preventDefault();
  navigate(input.value);
});

reloadButton?.addEventListener('click', () => {
  try {
    frame.contentWindow.location.reload();
  } catch {
    navigate(lastAddress || boot.target);
  }
});

backButton?.addEventListener('click', () => {
  try {
    frame.contentWindow.history.back();
  } catch {
    /* nothing to go back to */
  }
});

async function main() {
  try {
    await ensureWorker();
    await ensureTransport();
    setStatus('ready', `egress ${base.slice(1)}`);
    if (splash) splash.hidden = true;
    const target = boot.target || '';
    if (target) navigate(target);
    else input.focus();
    setInterval(syncFromFrame, 500);
  } catch (err) {
    fail(err.message || String(err));
  }
}

main();
