import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { newSessionHash, nowIso, hostOf, pathOf } from './util.js';

const HISTORY_LIMIT = 500;
const HOST_LIMIT = 200;
const PERSIST_DEBOUNCE_MS = 400;

function emptySession({ config, hash, label }) {
  return {
    hash,
    config,
    label: label || '',
    createdAt: nowIso(),
    lastSeenAt: nowIso(),
    revoked: false,
    stats: { requests: 0, connects: 0, bytesUp: 0, bytesDown: 0 },
    hosts: {},
    history: [],
    cookies: [],
    // Per-session ad blocker: on by default at the conservative level.
    blocker: { enabled: true, level: 'standard' },
    blocked: 0,
  };
}

function normalise(session, config) {
  const base = emptySession({ config, hash: session.hash, label: session.label });
  const merged = { ...base, ...session };
  merged.config = config;
  merged.stats = { ...base.stats, ...(session.stats || {}) };
  merged.hosts = session.hosts && typeof session.hosts === 'object' ? session.hosts : {};
  merged.history = Array.isArray(session.history) ? session.history : [];
  merged.cookies = Array.isArray(session.cookies) ? session.cookies : [];
  merged.revoked = Boolean(session.revoked);
  const blocker = session.blocker && typeof session.blocker === 'object' ? session.blocker : {};
  merged.blocker = {
    enabled: blocker.enabled !== false,
    level: blocker.level === 'aggressive' ? 'aggressive' : 'standard',
  };
  merged.blocked = Number.isFinite(session.blocked) ? session.blocked : 0;
  return merged;
}

/**
 * Per-config session store.
 *
 * One JSON document per config (`<data>/sessions-<config>.json`), written
 * atomically (temp file + rename) and debounced. Each worker owns exactly one
 * file, so there is never more than one writer. The router only reads through
 * the worker's internal API.
 *
 * The public surface is what a SQLite-backed implementation has to match later;
 * see SPEC.md §8.3.
 */
export class SessionStore {
  constructor({ dir, config, log = () => {} }) {
    this.dir = dir;
    this.config = config;
    this.log = log;
    this.file = path.join(dir, `sessions-${config}.json`);
    this.sessions = new Map();
    this._timer = null;
    this._writing = Promise.resolve();
    this._closed = false;
  }

  async load() {
    await fsp.mkdir(this.dir, { recursive: true });
    try {
      const raw = await fsp.readFile(this.file, 'utf8');
      const doc = JSON.parse(raw);
      for (const [hash, session] of Object.entries(doc.sessions || {})) {
        this.sessions.set(hash, normalise(session, this.config));
      }
    } catch (err) {
      if (err.code !== 'ENOENT') {
        this.log('store_load_failed', { file: this.file, error: err.message });
        // Keep the broken file for inspection instead of silently overwriting it.
        const backup = `${this.file}.corrupt-${Date.now()}`;
        await fsp.rename(this.file, backup).catch(() => {});
      }
    }
    return this;
  }

  list() {
    return [...this.sessions.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  get(hash) {
    return this.sessions.get(hash) || null;
  }

  /** A hash that routes: exists and is not revoked. */
  active(hash) {
    const session = this.get(hash);
    if (!session || session.revoked) return null;
    return session;
  }

  create({ label = '' } = {}) {
    let hash = newSessionHash();
    while (this.sessions.has(hash)) hash = newSessionHash();
    const session = emptySession({ config: this.config, hash, label });
    this.sessions.set(hash, session);
    this._schedule();
    return session;
  }

  revoke(hash) {
    const session = this.get(hash);
    if (!session) return null;
    session.revoked = true;
    session.revokedAt = nowIso();
    this._schedule();
    return session;
  }

  remove(hash) {
    const existed = this.sessions.delete(hash);
    if (existed) this._schedule();
    return existed;
  }

  touch(hash, { host = '', countRequest = true } = {}) {
    const session = this.get(hash);
    if (!session) return null;
    session.lastSeenAt = nowIso();
    if (countRequest) session.stats.requests += 1;
    if (host) this._countHost(session, host);
    this._schedule();
    return session;
  }

  recordConnection(hash, { bytesUp = 0, bytesDown = 0 } = {}) {
    const session = this.get(hash);
    if (!session) return null;
    session.stats.connects += 1;
    session.stats.bytesUp += bytesUp;
    session.stats.bytesDown += bytesDown;
    session.lastSeenAt = nowIso();
    this._schedule();
    return session;
  }

  recordBytes(hash, { bytesUp = 0, bytesDown = 0 } = {}) {
    const session = this.get(hash);
    if (!session) return null;
    session.stats.bytesUp += bytesUp;
    session.stats.bytesDown += bytesDown;
    this._schedule();
    return session;
  }

  addHistory(hash, { url = '', source = 'client' } = {}) {
    const session = this.get(hash);
    if (!session || !url) return null;
    const host = hostOf(url);
    if (!host) return null;
    session.history.unshift({
      ts: nowIso(),
      host,
      path: pathOf(url).slice(0, 512),
      source,
    });
    if (session.history.length > HISTORY_LIMIT) session.history.length = HISTORY_LIMIT;
    session.lastSeenAt = nowIso();
    this._countHost(session, host);
    this._schedule();
    return session;
  }

  /** Toggle or retune the blocker for one session. Unknown fields are ignored. */
  setBlocker(hash, patch = {}) {
    const session = this.get(hash);
    if (!session) return null;
    const next = { ...session.blocker };
    if (typeof patch.enabled === 'boolean') next.enabled = patch.enabled;
    if (patch.level === 'standard' || patch.level === 'aggressive') next.level = patch.level;
    session.blocker = next;
    session.lastSeenAt = nowIso();
    this._schedule();
    return session.blocker;
  }

  addBlocked(hash, count = 1) {
    const session = this.get(hash);
    if (!session) return 0;
    const added = Math.max(0, Math.min(1000, Number(count) || 0));
    session.blocked += added;
    this._schedule();
    return session.blocked;
  }

  setCookies(hash, cookies) {
    const session = this.get(hash);
    if (!session) return null;
    session.cookies = (Array.isArray(cookies) ? cookies : []).slice(-500);
    session.lastSeenAt = nowIso();
    this._schedule();
    return session.cookies;
  }

  summary() {
    return this.list().map((session) => ({
      hash: session.hash,
      config: session.config,
      label: session.label,
      createdAt: session.createdAt,
      lastSeenAt: session.lastSeenAt,
      revoked: session.revoked,
      stats: session.stats,
      hosts: Object.keys(session.hosts).length,
      topHosts: Object.entries(session.hosts)
        .sort((a, b) => b[1] - a[1])
        .slice(0, 5)
        .map(([host, count]) => ({ host, count })),
    }));
  }

  _countHost(session, host) {
    session.hosts[host] = (session.hosts[host] || 0) + 1;
    const keys = Object.keys(session.hosts);
    if (keys.length > HOST_LIMIT) {
      const keep = keys
        .sort((a, b) => session.hosts[b] - session.hosts[a])
        .slice(0, HOST_LIMIT);
      const next = {};
      for (const key of keep) next[key] = session.hosts[key];
      session.hosts = next;
    }
  }

  _schedule() {
    if (this._closed) return;
    if (this._timer) return;
    this._timer = setTimeout(() => {
      this._timer = null;
      this._queueWrite();
    }, PERSIST_DEBOUNCE_MS);
    if (typeof this._timer.unref === 'function') this._timer.unref();
  }

  _queueWrite() {
    const doc = JSON.stringify({ version: 1, config: this.config, sessions: Object.fromEntries(this.sessions) });
    this._writing = this._writing.then(async () => {
      await fsp.mkdir(this.dir, { recursive: true });
      const tmp = `${this.file}.tmp-${process.pid}`;
      await fsp.writeFile(tmp, doc, { mode: 0o600 });
      await fsp.rename(tmp, this.file);
    }).catch((err) => {
      this.log('store_write_failed', { file: this.file, error: err.message });
    });
    return this._writing;
  }

  async flush() {
    if (this._timer) {
      clearTimeout(this._timer);
      this._timer = null;
      this._queueWrite();
    }
    await this._writing;
  }

  async close() {
    this._closed = true;
    await this.flush();
  }
}

export function readInternalToken(file) {
  try {
    return fs.readFileSync(file, 'utf8').trim();
  } catch {
    return '';
  }
}
