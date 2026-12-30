import setCookieParser from 'set-cookie-parser';

/**
 * Server-side cookie jar for one session (SPEC §8.1).
 *
 * The jar is the thing that makes a session portable: cookies live here, keyed
 * by (domain, path, name), not in whichever browser happens to be open. The
 * service worker asks this jar for the Cookie header of a request and hands
 * back every Set-Cookie it receives.
 */

export function normaliseDomain(host) {
  return String(host || '').toLowerCase().replace(/^\./, '');
}

export function domainMatches(host, domain) {
  const cleanHost = normaliseDomain(host);
  const cleanDomain = normaliseDomain(domain);
  if (!cleanHost || !cleanDomain) return false;
  return cleanHost === cleanDomain || cleanHost.endsWith(`.${cleanDomain}`);
}

export function pathMatches(requestPath, cookiePath) {
  const target = requestPath || '/';
  const prefix = cookiePath || '/';
  if (target === prefix) return true;
  if (!target.startsWith(prefix)) return false;
  return prefix.endsWith('/') || target[prefix.length] === '/';
}

function keyOf(cookie) {
  return `${cookie.domain}|${cookie.path}|${cookie.name}`;
}

function toIso(value) {
  if (!value) return '';
  const date = value instanceof Date ? value : new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString() : '';
}

export class CookieJar {
  constructor(list = []) {
    this.cookies = new Map();
    for (const cookie of list) this.set(cookie);
  }

  static from(list) {
    return new CookieJar(Array.isArray(list) ? list : []);
  }

  set(cookie) {
    if (!cookie || !cookie.name) return null;
    const entry = {
      name: String(cookie.name),
      value: String(cookie.value ?? ''),
      domain: normaliseDomain(cookie.domain),
      path: cookie.path || '/',
      expires: toIso(cookie.expires),
      secure: Boolean(cookie.secure),
      httpOnly: Boolean(cookie.httpOnly),
      sameSite: cookie.sameSite || '',
    };
    if (!entry.domain) return null;
    this.cookies.set(keyOf(entry), entry);
    return entry;
  }

  /** Store every Set-Cookie header value returned for `url`. */
  addSetCookie(headerValues, url) {
    const parsed = setCookieParser.parse(headerValues, { decodeValues: false });
    const host = new URL(url).hostname;
    const defaultPath = (() => {
      const pathname = new URL(url).pathname || '/';
      const index = pathname.lastIndexOf('/');
      return index <= 0 ? '/' : pathname.slice(0, index);
    })();
    const stored = [];
    for (const raw of parsed) {
      stored.push(
        this.set({
          name: raw.name,
          value: raw.value,
          domain: raw.domain || host,
          path: raw.path || defaultPath,
          expires: raw.expires,
          secure: raw.secure,
          httpOnly: raw.httpOnly,
          sameSite: raw.sameSite,
        }),
      );
    }
    return stored.filter(Boolean);
  }

  prune(now = Date.now()) {
    for (const [key, cookie] of this.cookies) {
      if (cookie.expires && new Date(cookie.expires).getTime() <= now) this.cookies.delete(key);
    }
  }

  matching(url) {
    this.prune();
    const target = new URL(url);
    const host = target.hostname;
    const secureOnly = target.protocol === 'https:';
    const result = [];
    for (const cookie of this.cookies.values()) {
      if (!domainMatches(host, cookie.domain)) continue;
      if (!pathMatches(target.pathname || '/', cookie.path)) continue;
      if (cookie.secure && !secureOnly) continue;
      result.push(cookie);
    }
    return result;
  }

  header(url) {
    return this.matching(url)
      .map((cookie) => `${cookie.name}=${cookie.value}`)
      .join('; ');
  }

  clear() {
    this.cookies.clear();
  }

  toJSON() {
    this.prune();
    return [...this.cookies.values()];
  }

  get size() {
    return this.cookies.size;
  }
}
