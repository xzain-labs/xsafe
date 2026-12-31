import express from 'express';
import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import httpProxy from 'http-proxy';
import { fileURLToPath } from 'node:url';

import { config, workerUrl } from './env.js';
import { SessionStore, readInternalToken } from './store.js';
import { createWorkerApp } from './worker.js';
import { createWispHandler } from './wisp.js';
import { Blocklist } from './blocklist.js';
import { createRewriteWsHandler, originFallback, encodeWithBase, isNavigation } from './rw/index.js';
import { isConfigId, slugify, safeEqual, normaliseTarget, ensureAdminToken } from './util.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const publicDir = path.resolve(here, '..', 'public');

function log(event, data = {}) {
  console.log(JSON.stringify({ ts: new Date().toISOString(), role: 'router', event, ...data }));
}

/** Configs are whatever is in the configs directory: drop a .conf, it appears. */
export function listConfigs(configsDir = config.configsDir) {
  let entries = [];
  try {
    entries = fs.readdirSync(configsDir);
  } catch {
    return [];
  }
  const configs = [];
  for (const entry of entries) {
    if (!entry.toLowerCase().endsWith('.conf')) continue;
    const id = slugify(entry);
    if (!isConfigId(id)) continue;
    let meta = {};
    const metaFile = path.join(configsDir, entry.replace(/\.conf$/i, '.json'));
    try {
      meta = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
    } catch {
      meta = {};
    }
    configs.push({
      id,
      file: entry,
      label: typeof meta.label === 'string' ? meta.label : id,
      expectIp: typeof meta.expectIp === 'string' ? meta.expectIp : '',
      expectCountry: typeof meta.expectCountry === 'string' ? meta.expectCountry : '',
    });
  }
  return configs.sort((a, b) => a.id.localeCompare(b.id));
}

/**
 * The default egress: no WireGuard, no container. It is served in-process by
 * the router, so `/direct/...` leaves from the server's own network and gets
 * the same sessions, cookie jar and history as any tunnelled config.
 */
export const DIRECT_CONFIG = {
  id: 'direct',
  file: '',
  label: 'Direct (no tunnel)',
  kind: 'direct',
  expectIp: '',
  expectCountry: '',
};

function allConfigs(configsDir = config.configsDir) {
  return [DIRECT_CONFIG, ...listConfigs(configsDir)];
}

function resolveWorker(configId) {
  if (configId === DIRECT_CONFIG.id) return `http://127.0.0.1:${config.port}/direct`;
  return workerUrl(configId);
}

/** Provisioner-written egress status: ok / leak / unknown. */
export function readEgressStatus(configId, dataDir = config.dataDir) {
  try {
    return JSON.parse(fs.readFileSync(path.join(dataDir, `egress-${configId}.json`), 'utf8'));
  } catch {
    return null;
  }
}

async function callWorker(configId, pathname, { method = 'GET', body, token, timeoutMs = 2500 } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(`${resolveWorker(configId)}${pathname}`, {
      method,
      signal: controller.signal,
      headers: {
        'x-xsafe-internal': token || readInternalToken(config.internalTokenFile),
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await response.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    return { ok: response.ok, status: response.status, json };
  } catch (err) {
    return { ok: false, status: 0, error: err.name === 'AbortError' ? 'timeout' : err.message };
  } finally {
    clearTimeout(timer);
  }
}

export async function startRouter() {
  let internalToken = config.internalToken || readInternalToken(config.internalTokenFile);
  // The provisioner creates the token; the router may boot first, so re-read it
  // when it is still missing instead of calling every worker with an empty header.
  const tokenNow = () => {
    if (!internalToken) internalToken = readInternalToken(config.internalTokenFile);
    return internalToken;
  };
  const admin = ensureAdminToken({ dataDir: config.dataDir, token: config.adminToken });
  // Answerable from the log: which token is in force, and where it came from.
  log('admin_token_source', { source: admin.source, generated: admin.generated, file: admin.file || undefined });
  const directStore = await new SessionStore({ dir: config.dataDir, config: DIRECT_CONFIG.id, log }).load();
  const directBlocklist = new Blocklist({ dataDir: config.dataDir, log });
  const directApp = createWorkerApp({
    configId: DIRECT_CONFIG.id,
    store: directStore,
    base: '/direct',
    internalToken,
    log,
    blocklist: directBlocklist,
  });
  const handleDirectRewriteWs = createRewriteWsHandler({ base: '/direct', store: directStore, log });
  const handleDirectWisp = createWispHandler({
    store: directStore,
    base: '/direct',
    log,
    blocklist: directBlocklist,
  });
  const proxy = httpProxy.createProxyServer({ ws: true, xfwd: true, proxyTimeout: 120000, timeout: 120000 });

  proxy.on('error', (err, req, res) => {
    log('proxy_error', { path: req?.url, error: err.message });
    if (res && typeof res.writeHead === 'function' && !res.headersSent) {
      res.writeHead(503, { 'content-type': 'text/html; charset=utf-8' });
      res.end(
        `<!doctype html><meta charset="utf-8"><title>xsafe — egress not ready</title>
         <body style="font:16px/1.5 system-ui;background:#0b0f14;color:#e6edf3;padding:3rem;max-width:44rem;margin:auto">
         <h1 style="font-size:1.3rem">The egress for this config is not answering.</h1>
         <p style="color:#9aa7b4">Its container is probably still starting, or the WireGuard tunnel is down.
         Check <a style="color:#58a6ff" href="/">the dashboard</a>.</p></body>`,
      );
    } else if (res && typeof res.end === 'function') {
      res.end();
    }
  });

  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', true);

  app.get('/health', (req, res) => {
    res.json({ ok: true, role: 'router', version: config.version, configs: allConfigs().map((c) => c.id) });
  });

  // ---- admin API ---------------------------------------------------------

  const requireAdmin = (req, res, next) => {
    const header = req.get('authorization') || '';
    const provided = header.startsWith('Bearer ') ? header.slice(7) : '';
    if (!safeEqual(provided, admin.token)) {
      return res.status(401).json({
        error: 'unauthorized',
        hint: admin.generated ? 'the generated token is in the file named in the router log' : '',
      });
    }
    next();
  };

  // JSON parsing is scoped to the API: proxied requests must reach the worker
  // with their body untouched.
  app.use('/api', express.json({ limit: '64kb' }), requireAdmin);

  app.get('/api/overview', async (req, res) => {
    const configs = allConfigs();
    const sessions = [];
    const health = [];

    await Promise.all(
      configs.map(async (cfg) => {
        const [summary, egress] = await Promise.all([
          callWorker(cfg.id, '/internal/sessions', { token: internalToken }),
          callWorker(cfg.id, '/health', { token: internalToken, timeoutMs: 1500 }),
        ]);
        health.push({
          ...cfg,
          egress: cfg.kind === 'direct' ? null : readEgressStatus(cfg.id),
          online: Boolean(summary.ok),
          error: summary.ok ? '' : summary.error || `HTTP ${summary.status}`,
          sessionCount: summary.json?.sessions?.length ?? 0,
          workerVersion: egress.json?.version || '',
        });
        for (const session of summary.json?.sessions ?? []) sessions.push(session);
      }),
    );

    sessions.sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));
    const totals = sessions.reduce(
      (acc, s) => {
        acc.sessions += 1;
        acc.requests += s.stats?.requests || 0;
        acc.connects += s.stats?.connects || 0;
        acc.bytesUp += s.stats?.bytesUp || 0;
        acc.bytesDown += s.stats?.bytesDown || 0;
        if (!s.revoked) acc.active += 1;
        return acc;
      },
      { sessions: 0, active: 0, requests: 0, connects: 0, bytesUp: 0, bytesDown: 0 },
    );

    res.json({
      version: config.version,
      build: config.gitSha,
      defaultConfig: config.defaultConfig,
      configs: health,
      sessions,
      totals,
    });
  });

  app.get('/api/sessions/:config/:hash', async (req, res) => {
    const result = await callWorker(req.params.config, `/internal/sessions/${req.params.hash}`, { token: internalToken });
    if (!result.ok) return res.status(result.status || 502).json({ error: result.error || 'worker error' });
    res.json(result.json);
  });

  app.post('/api/sessions', async (req, res) => {
    const configs = allConfigs();
    const requested = String(req.body?.config || config.defaultConfig || configs[0]?.id || '');
    if (!configs.some((c) => c.id === requested)) {
      return res.status(400).json({ error: `unknown config: ${requested || '(none provisioned)'}` });
    }
    const result = await callWorker(requested, '/internal/sessions', {
      method: 'POST',
      body: { label: String(req.body?.label || '').slice(0, 64) },
      token: internalToken,
    });
    if (!result.ok) return res.status(502).json({ error: result.error || 'worker error' });
    const session = result.json.session;
    res.status(201).json({ session, url: `/${session.config}/${session.hash}/` });
  });

  app.post('/api/sessions/:config/:hash/revoke', async (req, res) => {
    const result = await callWorker(req.params.config, `/internal/sessions/${req.params.hash}/revoke`, {
      method: 'POST',
      token: internalToken,
    });
    if (!result.ok) return res.status(result.status || 502).json({ error: result.error || 'worker error' });
    res.json(result.json);
  });

  app.delete('/api/sessions/:config/:hash', async (req, res) => {
    const result = await callWorker(req.params.config, `/internal/sessions/${req.params.hash}`, {
      method: 'DELETE',
      token: internalToken,
    });
    if (!result.ok) return res.status(result.status || 502).json({ error: result.error || 'worker error' });
    res.json(result.json);
  });

  app.post('/api/egress-check', async (req, res) => {
    const configId = String(req.body?.config || config.defaultConfig || allConfigs()[0]?.id || '');
    if (!configId) return res.status(400).json({ error: 'no config provisioned' });
    const result = await callWorker(configId, '/internal/egress-check', {
      method: 'POST',
      token: internalToken,
      timeoutMs: 12000,
    });
    if (!result.ok) return res.status(502).json({ error: result.error || `HTTP ${result.status}` });
    res.json({ config: configId, ...result.json });
  });

  app.get('/api/configs', (req, res) => {
    res.json({ configs: allConfigs(), defaultConfig: config.defaultConfig });
  });

  // ---- dashboard ---------------------------------------------------------

  app.use(express.static(path.join(publicDir, 'dashboard'), { index: 'index.html', extensions: ['html'] }));

  // A page rewritten by the server-side engine sometimes navigates to a
  // root-relative path of its own (`/watch?v=…`), which arrives at our root with
  // no session in it. The referrer says which session and site it belonged to,
  // so it is redirected back into that session's proxy path. The handler skips
  // paths that are already proxied, which is what made an earlier version of
  // this loop; see tests/rw/router.mjs.
  app.use(
    originFallback({
      store: directStore,
      log,
      config: 'direct',
      // The router's copy of the session file can be behind the worker that
      // wrote it, so it re-reads before deciding, and it mints through the
      // worker rather than writing a second copy of the same file.
      lookup: async (hash) => {
        try {
          await directStore.load();
        } catch {
          /* keep whatever it has */
        }
        return directStore.active(hash);
      },
      mint: async (label) => {
        const created = await callWorker('direct', '/internal/sessions', { method: 'POST', body: {}, token: internalToken });
        if (!created.ok) {
          log('rw_mint_failed', { label, error: created.error || '' });
          return '';
        }
        return created.json.session.hash;
      },
    }),
  );

  // ---- public routing ----------------------------------------------------

  const notFound = (res, message, hint = '') => {
    res.status(404).type('html').send(
      `<!doctype html><meta charset="utf-8"><title>xsafe — not found</title>
       <body style="font:16px/1.5 system-ui;background:#0b0f14;color:#e6edf3;padding:3rem;max-width:44rem;margin:auto">
       <h1 style="font-size:1.3rem">${message}</h1>
       <p style="color:#9aa7b4">${hint || 'Check the address, or open <a style="color:#58a6ff" href="/">the dashboard</a>.'}</p></body>`,
    );
  };

  // `/direct` is served in-process: the built-in no-tunnel egress. It must sit
  // before the friendly-URL and proxy routes so /direct/internal/* is not read
  // as a target.
  app.get('/direct', (req, res) => res.redirect(302, '/'));
  app.use((req, res, next) => {
    if (req.path === '/direct') return directApp(req, res, next);
    if (!req.path.startsWith('/direct/')) return next();
    const second = req.path.slice('/direct/'.length).split('/')[0];
    // Only session, internal and health paths belong to the direct app; anything
    // else is a target for the friendly-URL route below.
    if (second === 'internal' || second === 'health' || /^[a-z0-9]{20,64}$/.test(second)) {
      return directApp(req, res, next);
    }
    return next();
  });

  app.get('/:configId', (req, res) => {
    const { configId } = req.params;
    const known = allConfigs();
    const match = known.find((c) => c.id === configId);
    if (!match) return notFound(res, 'Unknown config.', `Provisioned configs: ${known.map((c) => c.id).join(', ') || 'none yet'}.`);
    res.redirect(302, `/${configId}/`);
  });

  /**
   * Friendly URL: /<config>/<target> creates a session and redirects to the
   * canonical /<config>/<session>/<target>. Anything whose second segment is a
   * session hash is proxied instead.
   */
  const friendly = async (req, res, next) => {
    const { configId, second } = req.params;
    if (!allConfigs().some((c) => c.id === configId)) return next();
    if (second === 'internal' || second === 'health') return next();
    if (/^[a-z0-9]{20,64}$/.test(second)) return next();
    // Only a navigation mints a session: an image or a no-cors fetch to a path
    // that happens to look like a host is not someone asking to open a page,
    // and minting one for it just leaves junk sessions behind.
    if (!isNavigation(req)) return next();

    const rest = req.originalUrl.slice(`/${configId}/`.length);
    const created = await callWorker(configId, '/internal/sessions', { method: 'POST', body: {}, token: internalToken });
    if (!created.ok) return notFound(res, 'Could not create a session on this config.', created.error || '');
    const hash = created.json.session.hash;
    // Land on the proxied URL, not the bare /<config>/<session>/<target> shape:
    // that shape is not a URL the engine serves, so the session appeared to
    // start and then went nowhere. The host stays exactly as typed.
    const encoded = encodeWithBase(`/${configId}/${hash}`, normaliseTarget(rest));
    res.redirect(302, encoded || `/${configId}/${hash}/`);
  };

  app.get('/:configId/:second', friendly);
  app.get('/:configId/:second/*', friendly);

  app.use('/:configId', (req, res) => {
    const configId = req.params.configId;
    if (!allConfigs().some((c) => c.id === configId)) {
      return notFound(res, 'Unknown config.', 'Drop a WireGuard .conf into the configs folder and it will appear here.');
    }
    if (req.path === `/${configId}/` || req.path === `/${configId}`) {
      return res.redirect(302, `/?config=${encodeURIComponent(configId)}`);
    }
    // app.use('/:configId') strips the mount path; the worker routes on the
    // full path (it owns /<config>/…), so restore it before proxying.
    req.url = req.originalUrl;
    proxy.web(req, res, { target: workerUrl(configId) });
  });

  const server = http.createServer((req, res) => {
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    res.setHeader('Cross-Origin-Embedder-Policy', 'require-corp');
    app(req, res);
  });

  server.on('upgrade', (req, socket, head) => {
    if (handleDirectWisp(req, socket, head)) return;
    if (handleDirectRewriteWs(req, socket, head)) return;
    const match = /^\/([a-z0-9][a-z0-9-]{0,39})\//.exec(req.url || '');
    const configId = match?.[1];
    if (!configId || !allConfigs().some((c) => c.id === configId)) {
      socket.destroy();
      return;
    }
    proxy.ws(req, socket, head, { target: workerUrl(configId) });
  });

  await new Promise((resolve) => server.listen({ port: config.port, host: '0.0.0.0' }, resolve));
  log('router_listening', { port: config.port, configs: listConfigs().map((c) => c.id) });

  const shutdown = () => {
    server.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  return { server, app };
}
