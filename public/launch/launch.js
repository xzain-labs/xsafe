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
const blockerGroup = document.getElementById('blocker');
const blockerToggle = document.getElementById('blocker-toggle');
const blockerLevels = document.getElementById('blocker-levels');
const blockedCount = document.getElementById('blocked-count');
const hideBar = document.getElementById('hide-bar');
const showBar = document.getElementById('show-bar');
const header = document.querySelector('header.bar');

const wispUrl = `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}${base}/${session}/wisp/`;
const transportUrl = `${base}/${session}/epoxy/index.mjs`;

let connection = null;
let lastReported = '';
let lastAddress = '';

const blockerEndpoint = `${base}/${session}/_blocker`;
const BAR_HIDDEN_KEY = 'xsafe.bar.hidden';
let blocker = { enabled: true, level: 'standard' };
let blockerMeta = { levels: null, cosmetic: { standard: [], aggressive: [] } };
let blockedTotal = 0;

function setStatus(state, text) {
  if (statusDot) {
    statusDot.classList.remove('ready', 'error');
    if (state) statusDot.classList.add(state);
    if (text) statusDot.title = text;
  }
}

function fail(message) {
  // A broken frame must never cost him the toolbar.
  setBarHidden(false);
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

/* ---------------------------------------------------------------- blocker */

function levelCounts() {
  const levels = blockerMeta.levels;
  if (!levels) return '';
  const standard = levels.standard;
  const aggressive = levels.aggressive;
  return (
    `Standard blocks ${standard.domains} ad and tracking domains and hides ${standard.cosmetic} kinds of ad slot. ` +
    `Aggressive adds ${aggressive.adds.domains} more domains (popunders, push nags, anti-adblock, social widgets) ` +
    `and ${aggressive.adds.cosmetic} more cosmetic rules, which is why it can hide parts of a site that are not ads.`
  );
}

function renderBlocker() {
  if (blockerToggle) {
    blockerToggle.textContent = blocker.enabled ? '\u{1F6E1}' : '\u{1F6E1}\u{FE0E}';
    blockerToggle.setAttribute('aria-pressed', String(blocker.enabled));
    blockerToggle.classList.toggle('off', !blocker.enabled);
    blockerToggle.title = blocker.enabled
      ? `Ad blocker: on, ${blocker.level}. Click to turn it off.`
      : 'Ad blocker: off. Click to turn it on.';
  }
  for (const button of blockerLevels ? blockerLevels.querySelectorAll('.level') : []) {
    const level = button.dataset.level;
    button.classList.toggle('active', level === blocker.level);
    button.disabled = !blocker.enabled;
    const counts = blockerMeta.levels && blockerMeta.levels[level];
    button.textContent = counts ? `${level === 'standard' ? 'Standard' : 'Aggressive'} ${counts.domains + counts.cosmetic}` : level;
  }
  if (blockerLevels) blockerLevels.title = levelCounts();
  if (blockedCount) blockedCount.textContent = `${blockedTotal} blocked`;
  if (blockerGroup) blockerGroup.classList.toggle('disabled', !blocker.enabled);
}

/** Cosmetic filtering: the selectors for the active level, inside the frame. */
function applyCosmetic() {
  const selectors = (blockerMeta.cosmetic && blockerMeta.cosmetic[blocker.level]) || [];
  if (!blocker.enabled || !selectors.length) {
    removeCosmetic();
    return;
  }
  let doc;
  try {
    doc = frame.contentDocument;
  } catch {
    return; // not same-origin yet; the next load event retries
  }
  if (!doc || !doc.head) return;
  let style = doc.getElementById('xsafe-cosmetic');
  if (!style) {
    style = doc.createElement('style');
    style.id = 'xsafe-cosmetic';
    doc.head.appendChild(style);
  }
  style.textContent = `${selectors.join(',\n')} { display: none !important; }`;
}

function removeCosmetic() {
  try {
    const style = frame.contentDocument?.getElementById('xsafe-cosmetic');
    if (style) style.remove();
  } catch {
    /* not same-origin */
  }
}

async function loadBlocker() {
  try {
    const response = await fetch(blockerEndpoint, { cache: 'no-store' });
    if (!response.ok) return;
    const body = await response.json();
    blocker = { enabled: body.enabled !== false, level: body.level === 'aggressive' ? 'aggressive' : 'standard' };
    blockerMeta = { levels: body.levels || null, cosmetic: body.cosmetic || blockerMeta.cosmetic };
    blockedTotal = Number(body.blocked) || 0;
  } catch {
    /* keep the defaults: blocking on, standard */
  }
  renderBlocker();
  pushBlockerToWorker();
  applyCosmetic();
}

function pushBlockerToWorker() {
  try {
    navigator.serviceWorker?.controller?.postMessage({ type: 'xsafe-blocker', config: blocker });
  } catch {
    /* the worker will read the state from _blocker on its next activate */
  }
}

async function saveBlocker(patch) {
  blocker = { ...blocker, ...patch };
  renderBlocker();
  pushBlockerToWorker();
  applyCosmetic();
  try {
    const response = await fetch(blockerEndpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(blocker),
    });
    if (response.ok) {
      const body = await response.json();
      blocker = { enabled: body.enabled !== false, level: body.level };
      renderBlocker();
    }
  } catch {
    /* the toolbar already shows the optimistic state; the next load re-reads it */
  }
}

blockerToggle?.addEventListener('click', () => saveBlocker({ enabled: !blocker.enabled }));

blockerLevels?.addEventListener('click', (event) => {
  const button = event.target.closest('.level');
  if (!button || button.disabled) return;
  if (button.dataset.level === blocker.level) return;
  saveBlocker({ level: button.dataset.level });
});

/* ------------------------------------------------------- toolbar visibility */

function setBarHidden(hidden) {
  document.body.classList.toggle('bar-hidden', hidden);
  if (header) header.hidden = hidden;
  if (showBar) showBar.hidden = !hidden;
  try {
    if (hidden) localStorage.setItem(BAR_HIDDEN_KEY, '1');
    else localStorage.removeItem(BAR_HIDDEN_KEY);
  } catch {
    /* private mode */
  }
}

function toggleBar() {
  setBarHidden(!document.body.classList.contains('bar-hidden'));
}

hideBar?.addEventListener('click', () => setBarHidden(true));
showBar?.addEventListener('click', () => setBarHidden(false));
// Reachable when the proxied page is broken or the bar was hidden by mistake.
window.addEventListener('keydown', (event) => {
  if (event.altKey && event.shiftKey && (event.key === 'X' || event.key === 'x')) {
    event.preventDefault();
    toggleBar();
  }
});

try {
  setBarHidden(localStorage.getItem(BAR_HIDDEN_KEY) === '1');
} catch {
  /* private mode: the bar starts visible */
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
    // The address bar gets the rw shape, composed by the same function the
    // engine uses: /<config>/<session>/rw/<scheme>/<host><path>. The old
    // /<config>/<session>/<target> shape is not a proxied URL at all, and a
    // reload of it lands back on this launcher.
    const rwPath = window.__xsafeCompose && window.__xsafeCompose.rwPath;
    const address = rwPath ? rwPath(base, session, decoded) : '';
    if (address) history.replaceState(null, '', address);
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

frame?.addEventListener('load', () => {
  applyCosmetic();
});

navigator.serviceWorker?.addEventListener('message', (event) => {
  const data = event.data;
  if (!data || data.type !== 'xsafe-blocker-state') return;
  if (Number.isFinite(data.blocked)) blockedTotal = data.blocked;
  if (typeof data.enabled === 'boolean') blocker.enabled = data.enabled;
  if (data.level === 'standard' || data.level === 'aggressive') blocker.level = data.level;
  renderBlocker();
});

async function main() {
  try {
    await ensureWorker();
    await ensureTransport();
    await loadBlocker();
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
