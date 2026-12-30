/**
 * Server-side destination blocklist.
 *
 * This is not a cosmetic filter in the page: Wisp refuses the TCP connection
 * before any bytes are fetched, so a blocked host never receives the request and
 * the answer never reaches the browser.
 *
 * Format: one domain per line. `#` starts a comment. Hosts-file lines are
 * accepted too (`0.0.0.0 doubleclick.net`), so a hosts list can be dropped in
 * unchanged.
 */

import fs from 'node:fs';
import path from 'node:path';

export const STARTER_BLOCKLIST = `# xsafe destination blocklist
# One domain per line; subdomains are blocked with it. # starts a comment.
# Replace or extend freely: this file is reloaded when it changes.

doubleclick.net
googleadservices.com
googlesyndication.com
google-analytics.com
adservice.google.com
amazon-adsystem.com
adnxs.com
adsrvr.org
criteo.com
criteo.net
outbrain.com
taboola.com
scorecardresearch.com
quantserve.com
moatads.com
pubmatic.com
rubiconproject.com
smartadserver.com
`;

export function blocklistPath(dataDir) {
  return path.join(dataDir, 'blocklist.txt');
}

export function ensureBlocklist(dataDir) {
  const file = blocklistPath(dataDir);
  try {
    fs.accessSync(file);
  } catch {
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(file, STARTER_BLOCKLIST, { mode: 0o644 });
  }
  return file;
}

/** Domains from a blocklist text, hosts-file lines included. */
export function parseBlocklist(text) {
  const domains = new Set();
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const line = rawLine.split('#')[0].trim();
    if (!line) continue;
    // hosts format: "0.0.0.0 domain" or "127.0.0.1 domain"
    const parts = line.split(/\s+/);
    const candidate = parts.length > 1 && /^[0-9a-f:.]+$/i.test(parts[0]) ? parts[1] : parts[0];
    const domain = candidate.toLowerCase().replace(/^\*?\./, '').replace(/\.$/, '');
    if (!/^[a-z0-9.-]+$/.test(domain) || !domain.includes('.')) continue;
    domains.add(domain);
  }
  return [...domains].sort();
}

/**
 * Anchored matchers: the domain itself and any subdomain, and nothing else.
 * `doubleclick.net.example.com` must not match, which a naive substring check
 * would get wrong.
 */
export function buildMatchers(domains) {
  return domains.map((domain) => new RegExp(`(^|\\.)${domain.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i'));
}

export function isBlocked(host, domains) {
  const target = String(host || '').toLowerCase().replace(/\.$/, '');
  if (!target) return false;
  return domains.some((domain) => target === domain || target.endsWith(`.${domain}`));
}

/**
 * Loads the file and reloads it when it changes on disk, so an edited list
 * takes effect without restarting the container.
 */
export class Blocklist {
  constructor({ dataDir, log = () => {} }) {
    this.file = ensureBlocklist(dataDir);
    this.log = log;
    this.domains = [];
    this.matchers = [];
    this.loadedAt = 0;
    this.mtimeMs = 0;
    this.reload(true);
  }

  reload(force = false) {
    let stat;
    try {
      stat = fs.statSync(this.file);
    } catch {
      this.domains = [];
      this.matchers = [];
      return { domains: 0, changed: true };
    }
    if (!force && stat.mtimeMs === this.mtimeMs) return { domains: this.domains.length, changed: false };

    const previous = this.domains.length;
    this.domains = parseBlocklist(fs.readFileSync(this.file, 'utf8'));
    this.matchers = buildMatchers(this.domains);
    this.mtimeMs = stat.mtimeMs;
    this.loadedAt = Date.now();
    this.log('blocklist_loaded', { file: this.file, domains: this.domains.length, previous });
    return { domains: this.domains.length, changed: true };
  }

  status() {
    return {
      file: this.file,
      domains: this.domains.length,
      sample: this.domains.slice(0, 8),
      loadedAt: this.loadedAt,
    };
  }
}
