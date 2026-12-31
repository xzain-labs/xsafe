import express from 'express';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { config } from './env.js';
import { SessionStore, readInternalToken } from './store.js';
import { mountEngine } from './uv.js';
import { createWispHandler } from './wisp.js';
import { isSessionHash, safeEqual } from './util.js';
import { CookieJar } from './cookies.js';
import { readResolvServers, hasDockerResolver, describeDns } from './dns.js';
import { Blocklist } from './blocklist.js';
import { mountRewriteRoutes, rewriteEnabled, createRewriteWsHandler, originFallback } from './rw/index.js';
import { summary as rulesSummary, rulesFor } from './rules.js';

/** What the toolbar needs to render the levels and apply cosmetic rules. */
function blockerView() {
  return {
    levels: rulesSummary(),
    cosmetic: { standard: rulesFor('standard').cosmetic, aggressive: rulesFor('aggressive').cosmetic },
  };
}

const here = path.dirname(fileURLToPath(import.meta.url));
const publicDir = path.resolve(here, '..', 'public');

export function logEvent(event, data = {}) {
  console.log(JSON.stringify({ ts: new Date().toISOString(), role: 'worker', event, ...data }));
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

let launcherTemplate = '';

function renderLauncher({ configId, base, session, target, short }) {
  if (!launcherTemplate) {
    launcherTemplate = fs.readFileSync(path.join(publicDir, 'launch', 'index.html'), 'utf8');
  }
  const bootstrap = { base, session, target, prefix: `${base}/${session}/service/` };
  return launcherTemplate
    .replaceAll('{{BASE}}', escapeHtml(base))
    .replaceAll('{{CONFIG}}', escapeHtml(configId))
    .replaceAll('{{SHORT}}', escapeHtml(short))
    .replaceAll('{{SESSION}}', escapeHtml(session))
    .replaceAll('{{TARGET_TEXT}}', escapeHtml(target || 'xsafe'))
    .replaceAll('{{BOOTSTRAP}}', JSON.stringify(bootstrap).replace(/</g, '\\u003c'));
}

/**
 * One config's whole HTTP surface: the session launcher, the proxy engine
 * assets, the session-scoped cookie jar and the internal API.
 *
 * A standalone worker serves this at `/<config>` from inside that config's
 * WireGuard namespace. The router serves the `direct` config in-process at
 * `/direct`, which is the "no tunnel" egress: same code, same session model,
 * different network position.
 */
export function createWorkerApp({ configId, store, base, internalToken = '', log = logEvent, blocklist = null }) {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', true);

  // The server-side rewriting engine reads raw request bodies, so it is mounted
  // ahead of the JSON parser. It is an addition beside the Ultraviolet path.
  if (rewriteEnabled()) mountRewriteRoutes(app, { base, store, log, blocklist });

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

  // Internal API. Mounted twice: at /internal for a standalone worker, and under
  // <base>/internal so the router can reach the in-process `direct` config with
  // the same call shape it uses for containerised workers.
  const internal = express.Router();
  internal.get('/sessions', (req, res) => {
    res.json({ config: configId, sessions: store.summary() });
  });

  internal.post('/sessions', (req, res) => {
    const session = store.create({ label: String(req.body?.label || '').slice(0, 64) });
    log('session_created', { config: configId, session: session.hash.slice(0, 6) });
    res.status(201).json({ session });
  });

  internal.get('/sessions/:hash', (req, res) => {
    const session = store.get(req.params.hash);
    if (!session) return res.status(404).json({ error: 'unknown session' });
    res.json({ session });
  });

  internal.post('/sessions/:hash/revoke', (req, res) => {
    const session = store.revoke(req.params.hash);
    if (!session) return res.status(404).json({ error: 'unknown session' });
    log('session_revoked', { config: configId, session: session.hash.slice(0, 6) });
    res.json({ session });
  });

  internal.delete('/sessions/:hash', (req, res) => {
    const removed = store.remove(req.params.hash);
    if (!removed) return res.status(404).json({ error: 'unknown session' });
    res.json({ removed: true });
  });

  /** Quality check: this process's own egress identity. */
  internal.post('/egress-check', async (req, res) => {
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
        log('egress_check_failed', { config: configId, source: source.url, error: err.message });
      }
    }
    res.status(502).json({ ok: false, error: 'egress check could not reach an IP echo service' });
  });

  const resolvFile = process.env.XSAFE_RESOLV_CONF || '/etc/resolv.conf';

  internal.get('/blocklist-status', (req, res) => {
    if (!blocklist) return res.json({ config: configId, domains: 0, file: '', sample: [] });
    blocklist.reload();
    res.json({ config: configId, ...blocklist.status() });
  });

  internal.get('/dns-status', (req, res) => {
    const servers = readResolvServers(resolvFile);
    res.json({
      config: configId,
      servers,
      dockerEmbedded: hasDockerResolver(servers),
      summary: describeDns(servers),
    });
  });

  // Proof rather than assumption: which resolver answered, and what it said.
  internal.post('/dns-check', async (req, res) => {
    const name = typeof req.body?.name === 'string' && req.body.name ? req.body.name : 'example.com';
    const servers = readResolvServers(resolvFile);
    const started = Date.now();
    try {
      const dns = await import('node:dns');
      const addresses = await dns.promises.resolve4(name);
      res.json({
        config: configId,
        name,
        addresses,
        servers,
        dockerEmbedded: hasDockerResolver(servers),
        ms: Date.now() - started,
      });
    } catch (err) {
      res.status(502).json({ config: configId, name, error: err.message, servers, ms: Date.now() - started });
    }
  });

  app.use('/internal', requireInternal, internal);
  app.use(`${base}/internal`, requireInternal, internal);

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

  // Per-session ad blocker state. The session hash is the credential, like the
  // rest of the session routes.
  app.get(`${base}/:session/_blocker`, (req, res) => {
    const session = store.get(req.session.hash);
    res.json({
      ...session.blocker,
      blocked: session.blocked,
      ...blockerView(),
    });
  });

  app.post(`${base}/:session/_blocker`, (req, res) => {
    const patch = {
      enabled: typeof req.body?.enabled === 'boolean' ? req.body.enabled : undefined,
      level: req.body?.level,
    };
    const blocker = store.setBlocker(req.session.hash, patch);
    if (!blocker) return res.status(404).json({ error: 'no such session' });
    res.json({ ...blocker, blocked: store.get(req.session.hash).blocked, ...blockerView() });
  });

  app.post(`${base}/:session/_blocked`, (req, res) => {
    const count = Number(req.body?.count) || 0;
    res.json({ blocked: store.addBlocked(req.session.hash, count) });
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
    try {
      return res.json({ cookies: jar.matching(url), header: jar.header(url) });
    } catch {
      return res.status(400).json({ error: 'bad url' });
    }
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
    res.type('html').send(renderLauncher({ configId, base, session: req.params.session, target: '', short: req.params.session.slice(0, 6) }));
  });

  app.get(`${base}/:session/*`, (req, res) => {
    const prefix = `${base}/${req.params.session}/`;
    const rest = req.originalUrl.slice(prefix.length);
    res.type('html').send(renderLauncher({ configId, base, session: req.params.session, target: rest, short: req.params.session.slice(0, 6) }));
  });

  if (rewriteEnabled()) app.use(originFallback({ base, store, log, config: configId }));

  app.use((req, res) => {
    res.status(404).json({ error: 'not found', path: req.path, config: configId });
  });

  return app;
}

/** A standalone worker: one config, one network namespace, one http server. */
export async function startWorker() {
  const configId = config.configId;
  if (!configId) throw new Error('XSAFE_CONFIG is required when XSAFE_ROLE=worker');

  // Fail closed: a tunnelled worker that still resolves through Docker's
  // embedded resolver would leak every hostname to the host network while
  // looking perfectly healthy. Refusing to start is the only safe answer.
  const resolvFile = process.env.XSAFE_RESOLV_CONF || '/etc/resolv.conf';
  const resolvers = readResolvServers(resolvFile);
  if (hasDockerResolver(resolvers)) {
    logEvent('dns_leak_risk', {
      config: configId,
      resolvFile,
      servers: resolvers,
      fix: 'the worker resolves through Docker 127.0.0.11, which answers from the host namespace. Start it through the image entrypoint with XSAFE_DNS_SERVERS set so the resolver list points inside the tunnel.',
    });
    process.exit(1);
  }
  logEvent('dns_configured', { config: configId, servers: resolvers, summary: describeDns(resolvers) });

  const blocklist = new Blocklist({ dataDir: config.dataDir, log: logEvent });

  const store = await new SessionStore({ dir: config.dataDir, config: configId, log: logEvent }).load();
  const internalToken = config.internalToken || readInternalToken(config.internalTokenFile);
  const base = `/${configId}`;
  const app = createWorkerApp({ configId, store, base, internalToken, blocklist });

  const server = http.createServer((req, res) => {
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    res.setHeader('Cross-Origin-Embedder-Policy', 'require-corp');
    app(req, res);
  });

  const handleWisp = createWispHandler({ store, base, log: logEvent, blocklist });
  const handleRewriteWs = createRewriteWsHandler({ base, store, log: logEvent });
  server.on('upgrade', (req, socket, head) => {
    if (handleRewriteWs(req, socket, head)) return;
    if (!handleWisp(req, socket, head)) socket.destroy();
  });

  await new Promise((resolve) => server.listen({ port: config.port, host: '0.0.0.0' }, resolve));
  logEvent('worker_listening', { config: configId, port: config.port, sessions: store.sessions.size });

  const shutdown = async () => {
    server.close();
    await store.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  return { server, store };
}
