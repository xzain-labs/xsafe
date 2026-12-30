/* End-to-end: real Chrome, real service worker, real Wisp transport, real site.
   Proves the vertical slice rather than the plumbing around it.

   Needs a Chrome binary (CHROME_PATH, default /usr/bin/google-chrome).
   Set XSAFE_E2E_TARGET to proxy a different site (default https://example.com). */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import puppeteer from 'puppeteer-core';

const root = path.resolve(import.meta.dirname, '..');
const chromePath = process.env.CHROME_PATH || '/usr/bin/google-chrome';
const target = process.env.XSAFE_E2E_TARGET || 'https://example.com';
const configId = process.env.XSAFE_E2E_CONFIG || 'us-21';
const expectText = process.env.XSAFE_E2E_EXPECT || '';

if (!fs.existsSync(chromePath)) {
  console.error(`e2e: no Chrome at ${chromePath}; set CHROME_PATH. Skipping.`);
  process.exit(0);
}

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xsafe-e2e-data-'));
const configsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xsafe-e2e-configs-'));
fs.writeFileSync(path.join(configsDir, 'us-21.conf'), '[Interface]\nPrivateKey = redacted\n');

const basePort = 19000 + Math.floor(Math.random() * 400);
const routerPort = basePort;
const workerPort = basePort + 1;
const origin = `http://127.0.0.1:${routerPort}`;
const env = {
  ...process.env,
  XSAFE_DATA_DIR: dataDir,
  XSAFE_CONFIGS_DIR: configsDir,
  XSAFE_INTERNAL_TOKEN: 'e2e-token',
  XSAFE_ADMIN_TOKEN: '',
};

const children = [];
function start(role, extra) {
  const child = spawn(process.execPath, [path.join(root, 'src', 'index.js')], {
    env: { ...env, XSAFE_ROLE: role, ...extra },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.output = '';
  child.stdout.on('data', (d) => (child.output += d));
  child.stderr.on('data', (d) => (child.output += d));
  children.push(child);
  return child;
}

function cleanup() {
  for (const child of children) child.kill('SIGTERM');
}

async function waitFor(url) {
  for (let i = 0; i < 60; i += 1) {
    try {
      const response = await fetch(url);
      if (response.ok) return;
    } catch {
      /* not up yet */
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(`timed out waiting for ${url}`);
}

async function main() {
  if (configId !== 'direct') start('worker', { XSAFE_CONFIG: 'us-21', PORT: String(workerPort) });
  start('router', {
    PORT: String(routerPort),
    XSAFE_WORKER_URL_US_21: `http://127.0.0.1:${workerPort}`,
  });

  if (configId !== 'direct') await waitFor(`http://127.0.0.1:${workerPort}/health`);
  await waitFor(`${origin}/health`);
  const adminToken = fs.readFileSync(path.join(dataDir, '.admin-token'), 'utf8').trim();
  const auth = { authorization: `Bearer ${adminToken}` };

  const created = await (
    await fetch(`${origin}/api/sessions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...auth },
      body: JSON.stringify({ config: configId, label: 'e2e' }),
    })
  ).json();
  const hash = created.session.hash;
  const prettyTarget = target.replace(/^https?:\/\//, '');
  const sessionUrl = `${origin}/${configId}/${hash}/${prettyTarget}`;

  const browser = await puppeteer.launch({
    executablePath: chromePath,
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu'],
  });

  let passed = false;
  try {
    const page = await browser.newPage();
    page.on('console', (msg) => console.log(`  [browser:${msg.type()}] ${msg.text()}`));
    page.on('pageerror', (err) => console.log(`  [browser:error] ${err.message}`));

    console.log(`e2e: opening ${sessionUrl} (config ${configId})`);
    await page.goto(sessionUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });

    const frameHandle = await page.waitForSelector('#frame', { timeout: 10000 });
    const frame = await frameHandle.contentFrame();
    if (!frame) throw new Error('the proxied frame never appeared');

    // A rendered proxied document: the frame URL is a service URL and the body
    // carries real text (not an error page).
    await frame.waitForFunction(
      (text) => {
        const body = document.body;
        if (!body) return false;
        const content = body.innerText.trim();
        if (text) return content.includes(text);
        return content.length > 40 && !content.startsWith('Error');
      },
      { timeout: 45000 },
      expectText,
    );
    const frameUrl = frame.url();
    if (!frameUrl.includes('/service/')) throw new Error(`frame did not stay in the proxy scope: ${frameUrl}`);
    const rendered = await frame.evaluate(() => document.body.innerText.slice(0, 120));
    console.log(`e2e: proxied page rendered "${rendered.split('\n')[0]}"`);

    const address = await page.$eval('#address', (input) => input.value);
    console.log(`e2e: address bar shows ${address}`);
    if (!address.includes(prettyTarget.split('/')[0])) throw new Error(`address bar did not track the target: ${address}`);

    await new Promise((resolve) => setTimeout(resolve, 2500));
    const detail = await (await fetch(`${origin}/api/sessions/${configId}/${hash}`, { headers: auth })).json();
    const stats = detail.session.stats;
    console.log(`e2e: stats requests=${stats.requests} connects=${stats.connects} down=${stats.stats?.bytesDown ?? stats.bytesDown}`);
    if (!stats.connects) throw new Error('no Wisp connection was recorded');
    if (!stats.bytesDown) throw new Error('no traffic was accounted');
    if (!detail.session.history.length) throw new Error('no history was reported');

    // The same URL in a fresh browser must reach the same session record.
    const second = await browser.createBrowserContext();
    const page2 = await second.newPage();
    await page2.goto(sessionUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
    const frame2Handle = await page2.waitForSelector('#frame', { timeout: 10000 });
    const frame2 = await frame2Handle.contentFrame();
    await frame2.waitForFunction(
      (text) => {
        const body = document.body;
        if (!body) return false;
        const content = body.innerText.trim();
        if (text) return content.includes(text);
        return content.length > 40 && !content.startsWith('Error');
      },
      { timeout: 45000 },
      expectText,
    );
    const after = await (await fetch(`${origin}/api/sessions/${configId}/${hash}`, { headers: auth })).json();
    if (after.session.stats.connects <= stats.connects) {
      throw new Error('the second browser did not reuse the same session');
    }
    console.log(`e2e: second browser used the same session (connects ${after.session.stats.connects})`);

    passed = true;
    console.log('e2e: PASS');
  } finally {
    await browser.close();
    cleanup();
  }

  process.exit(passed ? 0 : 1);
}

main().catch((err) => {
  console.error(`e2e: FAIL — ${err.message}`);
  for (const child of children) {
    if (child.output) console.error(`--- ${child.label || 'server'} output ---\n${child.output.slice(-2000)}`);
  }
  cleanup();
  process.exit(1);
});
