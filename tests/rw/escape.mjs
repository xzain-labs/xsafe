import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';

import { startOrigin } from './origin.mjs';

/**
 * Escape test: can the top frame leave our origin?
 *
 * Every page below tries one way out, aimed at the local test origin so nothing
 * touches the internet. After each attempt the check is the same and it is the
 * only thing that matters: the top document's URL must still be ours.
 *
 * A page that gets out means the proxied document was replaced by the real
 * site, and from that moment nothing on it says anything about the engine.
 *
 * Run: node tests/rw/escape.mjs
 */

process.env.XSAFE_DATA_DIR = '/tmp/xsafe-rw-escape';
process.env.XSAFE_CONFIGS_DIR = '/tmp/xsafe-rw-escape-configs';
fs.rmSync('/tmp/xsafe-rw-escape', { recursive: true, force: true });

const { createWorkerApp } = await import('../../src/worker.js');
const { SessionStore } = await import('../../src/store.js');

const origin = await startOrigin();
const store = await new SessionStore({ dir: '/tmp/xsafe-rw-escape', config: 'direct' }).load();
const session = store.create({ label: 'escape' });
const app = createWorkerApp({ configId: 'direct', store, base: '/direct', internalToken: '' });
const server = http.createServer((req, res) => app(req, res));
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;
const prefix = `http://127.0.0.1:${port}/direct/${session.hash}/rw/http/127.0.0.1:${origin.port}`;
const away = `http://127.0.0.1:${origin.port}/page2.html`;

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

const { default: puppeteer } = await import('puppeteer-core');
const browser = await puppeteer.launch({
  executablePath: '/usr/bin/google-chrome',
  headless: true,
  args: ['--no-sandbox', '--disable-dev-shm-usage'],
});

/** Load one escape page and report where the top document ended up. */
async function attempt(name, body, { wait = 700 } = {}) {
  const page = await browser.newPage();
  await page.goto(`${prefix}/escape/${name}.html`, { waitUntil: 'domcontentloaded', timeout: 45000 });
  await new Promise((resolve) => setTimeout(resolve, wait));
  const state = await page.evaluate(() => ({
    url: location.href,
    title: document.title,
    marker: Boolean(document.getElementById('escape-page')),
  }));
  await page.close();
  const stayed = state.url.startsWith(prefix);
  return { name, stayed, ...state };
}

const cases = [
  ['anchor-absolute', 'an anchor whose href is absolute, clicked by a script'],
  ['anchor-target-top', 'an anchor with target=_top whose href is absolute'],
  ['anchor-setattribute', 'an anchor whose href is set with setAttribute, then clicked'],
  ['anchor-innerhtml', 'an anchor written with innerHTML, then clicked'],
  ['meta-refresh', 'a meta refresh pointing at an absolute URL'],
  ['form-absolute', 'a form whose action is absolute, submitted'],
  ['window-open-self', 'window.open(url, "_self")'],
  ['location-assign', 'location.assign(absolute)'],
  ['location-replace', 'location.replace(absolute)'],
  ['location-href', 'location.href = absolute'],
  ['pushstate-absolute', 'history.pushState with an absolute URL'],
  ['window-location-href', 'window.location.href = absolute'],
  ['location-bare', 'a bare location = absolute assignment'],
  ['surface-consistency', 'a page that navigates to its canonical URL when the URL surfaces disagree'],
  ['canonical-link', 'a page that navigates to its canonical link when it differs from location.href'],
  ['location-root-relative', 'a bare location = "/path" assignment, which lands at our root'],
];

const report = [];
for (const [name] of cases) {
  process.stdout.write(`  ... ${name}\n`);
  const outcome = await attempt(name, null);
  report.push(outcome);
  console.log(`  ${outcome.stayed ? 'stayed' : 'LEFT  '} ${name} -> ${outcome.url.slice(0, 100)}`);
}

// A page that mutates the DOM hard must not take the renderer down.
const churnPage = await browser.newPage();
let crashed = null;
churnPage.on('error', (error) => {
  crashed = error.message;
});
await churnPage.goto(`${prefix}/escape/churn.html`, { waitUntil: 'domcontentloaded', timeout: 45000 });
await new Promise((resolve) => setTimeout(resolve, 4000));
let churnState = null;
try {
  churnState = await churnPage.evaluate(() => ({ title: document.title, nodes: document.querySelectorAll('*').length }));
} catch (error) {
  churnState = { error: error.message };
}
await churnPage.close();

await browser.close();
server.close();
await origin.close();
await store.close();

for (const outcome of report) {
  const description = cases.find(([name]) => name === outcome.name)?.[1] || outcome.name;
  check(`stays ours: ${outcome.name} (${description})`, () => {
    assert.ok(outcome.stayed, `left our origin for ${outcome.url}`);
  });
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} escape checks passed`);
if (failed.length) {
  for (const item of failed) console.log(`  - ${item.name}: ${item.error}`);
  process.exit(1);
}
process.exit(0);
