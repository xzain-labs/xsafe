import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const BASE32 = 'abcdefghijklmnopqrstuvwxyz234567';

export function newSessionHash() {
  // 128 random bits, base32, no padding: 26 characters, lowercase.
  const bytes = crypto.randomBytes(16);
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += BASE32[(value << (5 - bits)) & 31];
  return out;
}

export function isSessionHash(value) {
  return typeof value === 'string' && /^[a-z0-9]{8,64}$/.test(value);
}

export function isConfigId(value) {
  return typeof value === 'string' && /^[a-z0-9][a-z0-9-]{0,39}$/.test(value);
}

export function slugify(name) {
  return String(name)
    .trim()
    .toLowerCase()
    .replace(/\.conf$/i, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
}

export function shortHash(hash) {
  return typeof hash === 'string' ? hash.slice(0, 6) : '';
}

export function safeEqual(a, b) {
  const left = Buffer.from(String(a ?? ''));
  const right = Buffer.from(String(b ?? ''));
  if (left.length !== right.length || left.length === 0) return false;
  return crypto.timingSafeEqual(left, right);
}

/**
 * Turns user input from the address bar into a URL to proxy.
 * Words become a DuckDuckGo search, hosts get https.
 */
export function normaliseTarget(input) {
  const raw = String(input || '').trim();
  if (!raw) return '';
  if (/^https?:\/\//i.test(raw)) return raw;
  if (/^[a-z0-9-]+(\.[a-z0-9-]+)+(:\d+)?(\/.*)?$/i.test(raw)) return `https://${raw}`;
  if (/^localhost(:\d+)?(\/.*)?$/i.test(raw)) return `http://${raw}`;
  return `https://duckduckgo.com/?q=${encodeURIComponent(raw)}`;
}

export function hostOf(url) {
  try {
    return new URL(url).hostname;
  } catch {
    return '';
  }
}

export function pathOf(url) {
  try {
    const parsed = new URL(url);
    return `${parsed.pathname}${parsed.search}`;
  } catch {
    return '';
  }
}

export function nowIso() {
  return new Date().toISOString();
}

export function formatBytes(n) {
  if (!Number.isFinite(n) || n <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const power = Math.min(Math.floor(Math.log(n) / Math.log(1024)), units.length - 1);
  return `${(n / 1024 ** power).toFixed(power === 0 ? 0 : 1)} ${units[power]}`;
}

/**
 * Dashboard token. A configured one wins; otherwise one is generated on first
 * start and kept in the data directory, so a fresh clone is usable without
 * editing anything and without the API ever being open by accident.
 */
export function ensureAdminToken({ dataDir, token = '', fileName = '.admin-token' }) {
  if (token) return { token, generated: false, file: '', source: 'env (XSAFE_ADMIN_TOKEN)' };
  const file = path.join(dataDir, fileName);
  try {
    const existing = fs.readFileSync(file, 'utf8').trim();
    if (existing.length >= 16) return { token: existing, generated: false, file, source: `file (${fileName})` };
  } catch {
    /* generate below */
  }
  const generated = crypto.randomBytes(16).toString('hex');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(file, `${generated}\n`, { mode: 0o600 });
  return { token: generated, generated: true, file, source: `generated (${fileName})` };
}
