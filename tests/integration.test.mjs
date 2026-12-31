import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');

async function waitFor(url, { attempts = 60, delay = 200 } = {}) {
  for (let i = 0; i < attempts; i += 1) {
    try {
      const response = await fetch(url);
      if (response.ok) return await response.json();
    } catch {
      /* not up yet */
    }
    await new Promise((resolve) => setTimeout(resolve, delay));
  }
  throw new Error(`timed out waiting for ${url}`);
}

function spawnServer(env, label) {
  const child = spawn(process.execPath, [path.join(root, 'src', 'index.js')], {
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const output = [];
  child.stdout.on('data', (chunk) => output.push(chunk.toString()));
  child.stderr.on('data', (chunk) => output.push(chunk.toString()));
  child.label = label;
  child.output = output;
  return child;
}

test('router + worker serve one session end to end', { timeout: 90000 }, async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xsafe-int-data-'));
  const configsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xsafe-int-configs-'));
  fs.writeFileSync(path.join(configsDir, 'us-21.conf'), '[Interface]\nPrivateKey = redacted\n');
  fs.writeFileSync(path.join(configsDir, 'us-21.json'), JSON.stringify({ label: 'US 21', expectIp: '11.11.11.34' }));

  const basePort = 18000 + Math.floor(Math.random() * 400);
  const routerPort = basePort;
  const workerPort = basePort + 1;
  const token = 'integration-token';

  const env = {
    XSAFE_DATA_DIR: dataDir,
    XSAFE_CONFIGS_DIR: configsDir,
    XSAFE_INTERNAL_TOKEN: token,
    XSAFE_ADMIN_TOKEN: '',
    NODE_ENV: 'test',
  };

  const worker = spawnServer(
    { ...env, XSAFE_ROLE: 'worker', XSAFE_CONFIG: 'us-21', PORT: String(workerPort) },
    'worker',
  );
  const router = spawnServer(
    {
      ...env,
      XSAFE_ROLE: 'router',
      PORT: String(routerPort),
      XSAFE_WORKER_URL_US_21: `http://127.0.0.1:${workerPort}`,
    },
    'router',
  );

  t.after(() => {
    worker.kill('SIGTERM');
    router.kill('SIGTERM');
  });

  const origin = `http://127.0.0.1:${routerPort}`;
  // The router generates a dashboard token when none is configured; every /api
  // call has to carry it, which is the point of the check below.
  let adminToken = '';
  const apiFetch = (url, options = {}) =>
    fetch(url, {
      ...options,
      headers: { ...(options.headers || {}), ...(adminToken ? { authorization: `Bearer ${adminToken}` } : {}) },
    });
  await waitFor(`http://127.0.0.1:${workerPort}/health`);
  const health = await waitFor(`${origin}/health`);
  adminToken = fs.readFileSync(path.join(dataDir, '.admin-token'), 'utf8').trim();
  assert.match(adminToken, /^[a-f0-9]{32}$/);
  assert.equal(health.ok, true);
  assert.deepEqual(health.configs, ['direct', 'us-21']);

  await t.test('dashboard and overview answer', async () => {
    const page = await fetch(`${origin}/`);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /xsafe/);

    const overview = await (await apiFetch(`${origin}/api/overview`)).json();
    assert.equal(overview.configs.length, 2);
    const direct = overview.configs.find((c) => c.id === 'direct');
    const tunnel = overview.configs.find((c) => c.id === 'us-21');
    assert.equal(direct.online, true);
    assert.equal(direct.kind, 'direct');
    assert.equal(tunnel.online, true);
    assert.equal(tunnel.label, 'US 21');
    assert.deepEqual(overview.sessions, []);
  });

  let hash;

  await t.test('a session can be created through the API', async () => {
    const response = await apiFetch(`${origin}/api/sessions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ config: 'us-21', label: 'test' }),
    });
    assert.equal(response.status, 201);
    const body = await response.json();
    hash = body.session.hash;
    assert.match(hash, /^[a-z2-7]{26}$/);
    assert.equal(body.url, `/us-21/${hash}/`);
  });

  await t.test('the launcher page carries config, session and bootstrap', async () => {
    const response = await fetch(`${origin}/us-21/${hash}/example.com`);
    assert.equal(response.status, 200);
    const html = await response.text();
    assert.match(html, /window\.__XSAFE__ = /);
    assert.match(html, new RegExp(`/us-21/${hash}/uv/uv.bundle.js`));
    assert.match(html, /"session":"[a-z2-7]{26}"/);
    assert.match(html, /"target":"example\.com"/);
    assert.match(html, /id="frame"/);
  });

  await t.test('the ultraviolet config is generated per session', async () => {
    const response = await fetch(`${origin}/us-21/${hash}/uv/uv.config.js`);
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type'), /javascript/);
    const script = await response.text();
    assert.match(script, new RegExp(`prefix: "/us-21/${hash}/service/"`));
    assert.match(script, new RegExp(`sw: "/us-21/${hash}/uv/uv.sw.js"`));
  });

  await t.test('engine assets are served under the session scope', async () => {
    const sw = await fetch(`${origin}/us-21/${hash}/uv/sw.js`);
    assert.equal(sw.status, 200);
    assert.match(await sw.text(), /importScripts/);

    const epoxy = await fetch(`${origin}/us-21/${hash}/epoxy/index.mjs`);
    assert.equal(epoxy.status, 200);
  });

  await t.test('client-reported history lands on the session record', async () => {
    const beacon = await fetch(`${origin}/us-21/${hash}/_history`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url: 'https://duckduckgo.com/?q=instinct' }),
    });
    assert.equal(beacon.status, 204);

    const detail = await (await apiFetch(`${origin}/api/sessions/us-21/${hash}`)).json();
    assert.equal(detail.session.history[0].host, 'duckduckgo.com');
    assert.equal(detail.session.history[0].path, '/?q=instinct');
  });

  await t.test('cookies are stored server-side per session', async () => {
    const store = await fetch(`${origin}/us-21/${hash}/_cookies`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        url: 'https://example.com/login',
        setCookie: ['sid=abc123; Path=/; Domain=example.com; HttpOnly'],
      }),
    });
    assert.equal(store.status, 200);

    const forUrl = await (await fetch(`${origin}/us-21/${hash}/_cookies?url=${encodeURIComponent('https://example.com/x')}`)).json();
    assert.equal(forUrl.header, 'sid=abc123');
    assert.equal(forUrl.cookies[0].httpOnly, true);

    const otherSite = await (await fetch(`${origin}/us-21/${hash}/_cookies?url=${encodeURIComponent('https://other.test/')}`)).json();
    assert.equal(otherSite.header, '');

    const cleared = await fetch(`${origin}/us-21/${hash}/_cookies`, { method: 'DELETE' });
    assert.equal(cleared.status, 204);
    const empty = await (await fetch(`${origin}/us-21/${hash}/_cookies`)).json();
    assert.deepEqual(empty.cookies, []);
  });

  await t.test('the direct config proxies without any tunnel config', async () => {
    const created = await (
      await apiFetch(`${origin}/api/sessions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ config: 'direct', label: 'direct' }),
      })
    ).json();
    const directHash = created.session.hash;
    assert.equal(created.session.config, 'direct');

    const launcher = await fetch(`${origin}/direct/${directHash}/example.com`);
    assert.equal(launcher.status, 200);
    const html = await launcher.text();
    assert.match(html, new RegExp(`/direct/${directHash}/uv/uv.bundle.js`));
    assert.match(html, /"base":"\/direct"/);

    const config = await (await fetch(`${origin}/direct/${directHash}/uv/uv.config.js`)).text();
    assert.match(config, new RegExp(`prefix: "/direct/${directHash}/service/"`));

    const cookies = await fetch(`${origin}/direct/${directHash}/_cookies`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url: 'https://example.com/', cookies: [{ name: 'd', value: '1', domain: 'example.com', path: '/' }] }),
    });
    assert.equal(cookies.status, 200);
    const forUrl = await (await fetch(`${origin}/direct/${directHash}/_cookies?url=${encodeURIComponent('https://example.com/')}`)).json();
    assert.equal(forUrl.header, 'd=1');

    const beacon = await fetch(`${origin}/direct/${directHash}/_history`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url: 'https://example.com/direct' }),
    });
    assert.equal(beacon.status, 204);
    const detail = await (await apiFetch(`${origin}/api/sessions/direct/${directHash}`)).json();
    assert.equal(detail.session.history[0].host, 'example.com');
    assert.equal(detail.session.cookies.length, 1);

    const friendly = await fetch(`${origin}/direct/example.com`, { redirect: 'manual', headers: { accept: 'text/html' } });
    assert.equal(friendly.status, 302);
    assert.match(friendly.headers.get('location'), /^\/direct\/[a-z2-7]{26}\/rw\/https\/example\.com$/);
  });

  await t.test('unknown sessions and configs are refused', async () => {
    const unknownSession = await fetch(`${origin}/us-21/${'z'.repeat(26)}/example.com`);
    assert.equal(unknownSession.status, 404);

    const unknownConfig = await fetch(`${origin}/nope-1/${hash}/example.com`);
    assert.equal(unknownConfig.status, 404);
  });

  await t.test('friendly URLs create a session and redirect to the canonical form', async () => {
    const response = await fetch(`${origin}/us-21/example.com`, { redirect: 'manual', headers: { accept: 'text/html' } });
    assert.equal(response.status, 302);
    const location = response.headers.get('location');
    assert.match(location, /^\/us-21\/[a-z2-7]{26}\/rw\/https\/example\.com$/);
  });

  await t.test('revoking a session stops it immediately', async () => {
    const revoke = await apiFetch(`${origin}/api/sessions/us-21/${hash}/revoke`, { method: 'POST' });
    assert.equal(revoke.status, 200);
    const after = await fetch(`${origin}/us-21/${hash}/example.com`);
    assert.equal(after.status, 404);
  });

  await t.test('with no configured admin token, one is generated instead of leaving the API open', async () => {
    const prodData = fs.mkdtempSync(path.join(os.tmpdir(), 'xsafe-prod-data-'));
    const prod = spawnServer(
      {
        ...env,
        XSAFE_ROLE: 'router',
        XSAFE_ADMIN_TOKEN: '',
        NODE_ENV: 'production',
        XSAFE_DATA_DIR: prodData,
        PORT: String(workerPort + 4),
        XSAFE_WORKER_URL_US_21: `http://127.0.0.1:${workerPort}`,
      },
      'router-prod',
    );
    t.after(() => prod.kill('SIGTERM'));
    const prodOrigin = `http://127.0.0.1:${workerPort + 4}`;
    await waitFor(`${prodOrigin}/health`);

    const denied = await fetch(`${prodOrigin}/api/overview`);
    assert.equal(denied.status, 401);

    const tokenFile = path.join(prodData, '.admin-token');
    assert.ok(fs.existsSync(tokenFile), 'expected a generated token file');
    assert.equal(fs.statSync(tokenFile).mode & 0o777, 0o600);
    const generated = fs.readFileSync(tokenFile, 'utf8').trim();

    const allowed = await fetch(`${prodOrigin}/api/overview`, {
      headers: { authorization: `Bearer ${generated}` },
    });
    assert.equal(allowed.status, 200);
  });

  await t.test('admin token is enforced when set', async () => {
    const guarded = spawnServer(
      {
        ...env,
        XSAFE_ROLE: 'router',
        XSAFE_ADMIN_TOKEN: 'secret-token',
        PORT: String(workerPort + 2),
        XSAFE_WORKER_URL_US_21: `http://127.0.0.1:${workerPort}`,
      },
      'router-auth',
    );
    t.after(() => guarded.kill('SIGTERM'));
    const guardedOrigin = `http://127.0.0.1:${workerPort + 2}`;
    await waitFor(`${guardedOrigin}/health`);

    const denied = await fetch(`${guardedOrigin}/api/overview`);
    assert.equal(denied.status, 401);

    const allowed = await fetch(`${guardedOrigin}/api/overview`, {
      headers: { authorization: 'Bearer secret-token' },
    });
    assert.equal(allowed.status, 200);
  });
});

test('a worker refuses to start when it would resolve through Docker', { timeout: 30000 }, async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xsafe-dnsint-data-'));
  const configsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xsafe-dnsint-configs-'));
  fs.writeFileSync(path.join(configsDir, 'us-21.conf'), '[Interface]\nPrivateKey = redacted\n');
  const port = 18600 + Math.floor(Math.random() * 200);

  const leakingResolv = path.join(dataDir, 'resolv-leak.conf');
  fs.writeFileSync(leakingResolv, 'nameserver 127.0.0.11\n');

  const env = {
    ...process.env,
    XSAFE_DATA_DIR: dataDir,
    XSAFE_CONFIGS_DIR: configsDir,
    XSAFE_INTERNAL_TOKEN: 'dns-token',
    XSAFE_ROLE: 'worker',
    XSAFE_CONFIG: 'us-21',
    PORT: String(port),
  };

  // Docker's embedded resolver present: exit non-zero, say why, do not listen.
  const leaking = spawn(process.execPath, [path.join(root, 'src', 'index.js')], {
    env: { ...env, XSAFE_RESOLV_CONF: leakingResolv },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  leaking.stdout.on('data', (chunk) => (output += chunk));
  leaking.stderr.on('data', (chunk) => (output += chunk));
  const code = await new Promise((resolve) => leaking.on('exit', resolve));
  assert.notEqual(code, 0, 'a leaking worker must not start');
  assert.match(output, /dns_leak_risk/);
  assert.match(output, /127\.0\.0\.11/);

  // A resolver inside the tunnel: starts, and reports what it uses.
  const goodResolv = path.join(dataDir, 'resolv-good.conf');
  fs.writeFileSync(goodResolv, 'nameserver 9.9.9.9\nnameserver 1.1.1.1\n');
  const good = spawn(process.execPath, [path.join(root, 'src', 'index.js')], {
    env: { ...env, PORT: String(port + 1), XSAFE_RESOLV_CONF: goodResolv },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => good.kill('SIGTERM'));
  const origin = `http://127.0.0.1:${port + 1}`;
  await waitFor(`${origin}/health`);
  const status = await (
    await fetch(`${origin}/internal/dns-status`, { headers: { 'x-xsafe-internal': 'dns-token' } })
  ).json();
  assert.deepEqual(status.servers, ['9.9.9.9', '1.1.1.1']);
  assert.equal(status.dockerEmbedded, false);
  assert.match(status.summary, /9\.9\.9\.9/);
});
