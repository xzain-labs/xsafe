import express from 'express';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { config } from './env.js';
import { SessionStore, readInternalToken } from './store.js';
import { mountEngine } from './uv.js';
import { attachWisp } from './wisp.js';
import { isSessionHash, safeEqual, hostOf } from './util.js';
import { CookieJar } from './cookies.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const publicDir = path.resolve(here, '..', 'public');

function log(event, data = {}) {
  console.log(JSON.stringify({ ts: new Date().toISOString(), role: 'worker', event, ...data }));
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

let launcherTemplate = '';

function renderLauncher({ base, session, target, short }) {
  if (!launcherTemplate) {
    launcherTemplate = fs.readFileSync(path.join(publicDir, 'launch', 'index.html'), 'utf8');
  }
  const bootstrap = {
    base,
    session,
    target,
    prefix: `${base}/${session}/service/`,
  };
  return launcherTemplate
    .replaceAll('{{BASE}}', escapeHtml(base))
    .replaceAll('{{CONFIG}}', escapeHtml(config.configId))
    .replaceAll('{{SHORT}}', escapeHtml(short))
    .replaceAll('{{SESSION}}', escapeHtml(session))
    .replaceAll('{{TARGET_TEXT}}', escapeHtml(target || 'xsafe'))
    .replaceAll('{{BOOTSTRAP}}', JSON.stringify(bootstrap).replace(/</g, '\\u003c'));
}

/**
 * The worker owns one config: the proxy engine assets, the launcher pages, the
 * Wisp transport and the session store for that config. It runs inside the
 * network namespace of that config's WireGuard container, so every socket it
 * opens leaves through the tunnel.
 */
export async function startWorker() {
  const configId = config.configId;
  if (!configId) throw new Error('XSAFE_CONFIG is required when XSAFE_ROLE=worker');

  const store = await new SessionStore({ dir: config.dataDir, config: configId, log }).load();
  const internalToken = config.internalToken || readInternalToken(config.internalTokenFile);
  const base = `/${configId}`;

  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', true);
  app.use(express.json({ limit: '64kb' }));

  app.get('/health', (req, res) => {
    res.json({ ok: true, role: 'worker', config: configId, sessions: store.sessions.size, version: config.version });
  });

  const requireInternal = (req, res, next) => {
    const provided = req.get('x-xsafe-internal') || '';
    const remote = req.socket.remoteAddress || '';
    const loopback = remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1';
    if (internalToken ? safeEqual(provided, internalToken) : loopback) return next();
    res.status(403).json({ error: 'forbidden' });
  };

  app.get('/internal/sessions', requireInternal, (req, res) => {
    res.json({ config: configId, sessions: store.summary() });
  });

  app.post('/internal/sessions', requireInternal, (req, res) => {
    const session = store.create({ label: String(req.body?.label || '').slice(0, 64) });
    log('session_created', { config: configId, session: session.hash.slice(0, 6) });
    res.status(201).json({ session });
  });

  app.get('/internal/sessions/:hash', requireInternal, (req, res) => {
    const session = store.get(req.params.hash);
    if (!session) return res.status(404).json({ error: 'unknown session' });
    res.json({ session });
  });

  app.post('/internal/sessions/:hash/revoke', requireInternal, (req, res) => {
    const session = store.revoke(req.params.hash);
    if (!session) return res.status(404).json({ error: 'unknown session' });
    log('session_revoked', { config: configId, session: session.hash.slice(0, 6) });
    res.json({ session });
  });

  app.delete('/internal/sessions/:hash', requireInternal, (req, res) => {
    const removed = store.remove(req.params.hash);
    if (!removed) return res.status(404).json({ error: 'unknown session' });
    res.json({ removed: true });
  });

  /**
   * Quality check: the request leaves from this process, which lives in the
   * config's egress namespace, so the answer is the egress identity.
   */
  app.post('/internal/egress-check', requireInternal, async (req, res) => {
    const started = Date.now();
    const sources = [
      { url: 'https://ipinfo.io/json', pick: (b) => ({ ip: b.ip, country: b.country, org: b.org, city: b.city }) },
      { url: 'https://api.ipify.org?format=json', pick: (b) => ({ ip: b.ip }) },
    ];
    for (const source of sources) {
      try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 8000);
        const response = await fetch(source.url, { signal: controller.signal, headers: { accept: 'application/json' } });
        clearTimeout(timer);
        if (!response.ok) continue;
        const body = await response.json();
        const picked = source.pick(body);
        if (!picked.ip) continue;
        return res.json({ ok: true, source: source.url, ...picked, ms: Date.now() - started });
      } catch (err) {
        log('egress_check_failed', { source: source.url, error: err.message });
      }
    }
    res.status(502).json({ ok: false, error: 'egress check could not reach an IP echo service' });
  });

  // ---- public, session-scoped routes -------------------------------------

  app.use(`${base}/:session`, (req, res, next) => {
    const hash = req.params.session;
    if (!isSessionHash(hash)) return next();
    const session = store.active(hash);
    if (!session) {
      return res.status(404).type('html').send(
        `<!doctype html><meta charset="utf-8"><title>xsafe — unknown session</title>
         <body style="font:16px/1.5 system-ui;background:#0b0f14;color:#e6edf3;padding:3rem;max-width:44rem;margin:auto">
         <h1 style="font-size:1.4rem">This session does not exist, or it was revoked.</h1>
         <p style="color:#9aa7b4">Create a new one in the dashboard, or check the link you were given.</p>
         <p><a href="/" style="color:#58a6ff">Open the dashboard</a></p></body>`,
      );
    }
    req.session = session;
    const isEngineAsset = /\/(uv|epoxy|baremux)\//.test(req.path);
    if (!isEngineAsset) store.touch(hash);
    next();
  });

  app.post(`${base}/:session/_history`, (req, res) => {
    const url = typeof req.body?.url === 'string' ? req.body.url.slice(0, 2048) : '';
    if (url) store.addHistory(req.session.hash, { url, source: 'client' });
    res.status(204).end();
  });

  // Server-side cookie jar for this session (SPEC §8.1). The session hash is
  // the credential, exactly like the rest of the session routes.
  app.get(`${base}/:session/_cookies`, (req, res) => {
    const jar = CookieJar.from(store.get(req.session.hash).cookies);
    const url = typeof req.query.url === 'string' ? req.query.url : '';
    if (!url) return res.json({ cookies: jar.toJSON() });
    let header = '';
    try {
      header = jar.header(url);
    } catch {
      return res.status(400).json({ error: 'bad url' });
    }
    res.json({ cookies: jar.matching(url), header });
  });

  app.post(`${base}/:session/_cookies`, (req, res) => {
    const jar = CookieJar.from(store.get(req.session.hash).cookies);
    const url = typeof req.body?.url === 'string' ? req.body.url : '';
    if (Array.isArray(req.body?.setCookie) && url) {
      try {
        jar.addSetCookie(req.body.setCookie, url);
      } catch {
        return res.status(400).json({ error: 'bad set-cookie or url' });
      }
    }
    for (const cookie of Array.isArray(req.body?.cookies) ? req.body.cookies : []) jar.set(cookie);
    store.setCookies(req.session.hash, jar.toJSON());
    res.json({ stored: jar.size });
  });

  app.delete(`${base}/:session/_cookies`, (req, res) => {
    store.setCookies(req.session.hash, []);
    res.status(204).end();
  });

  mountEngine(app, { base });

  app.use(`${base}/:session/app`, express.static(path.join(publicDir, 'launch'), { index: false, redirect: false }));

  app.get(`${base}/:session`, (req, res) => {
    res.type('html').send(renderLauncher({ base, session: req.params.session, target: '', short: req.params.session.slice(0, 6) }));
  });

  app.get(`${base}/:session/*`, (req, res) => {
    const prefix = `${base}/${req.params.session}/`;
    const rest = req.originalUrl.slice(prefix.length);
    res.type('html').send(renderLauncher({ base, session: req.params.session, target: rest, short: req.params.session.slice(0, 6) }));
  });

  app.use((req, res) => {
    res.status(404).json({ error: 'not found', path: req.path });
  });

  const server = http.createServer((req, res) => {
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    res.setHeader('Cross-Origin-Embedder-Policy', 'require-corp');
    app(req, res);
  });

  attachWisp(server, { store, base, log });

  await new Promise((resolve) => server.listen({ port: config.port, host: '0.0.0.0' }, resolve));
  log('worker_listening', { config: configId, port: config.port, sessions: store.sessions.size });

  const shutdown = async () => {
    server.close();
    await store.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  return { server, store };
}
