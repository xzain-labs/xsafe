/**
 * Server-side rewriting: the mapping between an absolute target URL and the
 * path we serve it from.
 *
 *   https://example.com/a/b?c=1   <->   /rw/https/example.com/a/b?c=1
 *
 * The scheme and host live in the first two path segments, so a page's own
 * relative links keep working without being touched: `b.css` in that page
 * resolves to `/rw/https/example.com/a/b.css`, which is exactly where the real
 * `b.css` lives. Only root-relative (`/x`), protocol-relative (`//host/x`) and
 * absolute (`https://host/x`) references have to be rewritten, because the
 * browser would otherwise resolve them against our own origin.
 */

export const ROUTE = 'rw';

export const PROXY_SCHEMES = new Set(['http', 'https', 'ws', 'wss']);

// Schemes that are not network fetches: leave them exactly as they are.
const PASSTHROUGH = /^(?:javascript|mailto|tel|sms|data|blob|about|chrome|chrome-extension|moz-extension|file|intent|magnet):/i;

/** Absolute URL -> `/rw/<scheme>/<host><path><search>`, or null if it is not proxyable. */
export function encodeUrl(input) {
  let url;
  try {
    url = input instanceof URL ? input : new URL(String(input));
  } catch {
    return null;
  }
  const scheme = url.protocol.slice(0, -1).toLowerCase();
  if (!PROXY_SCHEMES.has(scheme)) return null;
  // A bare origin keeps the slash the author wrote: `"https://host" + "/x"`
  // must not become `//x`, and `"https://host/" + "x"` must not become
  // `hostx`. The parsed URL cannot tell the two apart, so the raw string does.
  const raw = String(input).split('#')[0].split('?')[0];
  const path = url.pathname === '/' ? (raw.endsWith('/') ? '/' : '') : url.pathname;
  return `/${ROUTE}/${scheme}/${url.host}${path}${url.search}`;
}

/** Same, but with the session prefix in front: `/<config>/<session>/rw/https/host/x`. */
export function encodeWithBase(base, input) {
  const encoded = encodeUrl(input);
  return encoded ? `${base}${encoded}` : null;
}

/**
 * `/rw/https/example.com/a/b?c=1` -> { scheme, host, path, search }.
 * `pathname` is the undecoded path, as it arrived on the wire.
 */
export function parseProxyPath(pathname) {
  if (typeof pathname !== 'string' || !pathname.startsWith(`/${ROUTE}/`)) return null;
  const rest = pathname.slice(ROUTE.length + 2);
  const slash = rest.indexOf('/');
  const authority = slash === -1 ? rest : rest.slice(0, slash);
  const at = authority.indexOf('/');
  const first = at === -1 ? authority : authority.slice(0, at);
  const scheme = first.toLowerCase();
  if (!PROXY_SCHEMES.has(scheme)) return null;
  const afterScheme = rest.slice(scheme.length + 1);
  if (!afterScheme) return null;
  const pathStart = afterScheme.indexOf('/');
  const host = pathStart === -1 ? afterScheme : afterScheme.slice(0, pathStart);
  if (!host) return null;
  const path = pathStart === -1 ? '/' : afterScheme.slice(pathStart);
  return { scheme, host, path };
}

/** The absolute upstream URL for an incoming proxy request. */
export function targetUrl({ scheme, host, path, search = '' }) {
  return `${scheme}://${host}${path}${search}`;
}

/**
 * Rewrite one reference found in a document that lives at `pageUrl`.
 *
 * Returns null when the reference must be left alone (relative URLs, hashes,
 * non-network schemes), so callers can tell "unchanged" from "rewritten".
 */
export function rewriteRef(pageUrl, ref, prefix = '') {
  if (typeof ref !== 'string') return null;
  const value = ref.trim();
  if (!value) return null;
  if (value.startsWith('#')) return null;
  if (value.startsWith(`/${ROUTE}/`)) return `${prefix}${value}`; // already ours
  if (PASSTHROUGH.test(value)) return null;
  if (value.startsWith('//')) {
    const encoded = encodeUrl(`https:${value}`);
    return encoded ? `${prefix}${encoded}` : null;
  }
  if (/^[a-z][a-z0-9+.-]*:/i.test(value)) {
    if (/^https?:\/\//i.test(value) || /^wss?:\/\//i.test(value)) {
      const encoded = encodeUrl(value);
      return encoded ? `${prefix}${encoded}` : null;
    }
    return null;
  }
  // Root-relative: the browser would resolve it against our origin.
  if (value.startsWith('/')) {
    try {
      const encoded = encodeUrl(new URL(value, pageUrl).href);
      return encoded ? `${prefix}${encoded}` : null;
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * A reference we generated, turned back into the URL the site meant. Used for
 * Referer and Origin, which some origins check, and for reporting.
 */
export function decodeProxyUrl(value) {
  if (typeof value !== 'string' || !value) return '';
  const index = value.indexOf(`/${ROUTE}/`);
  if (index === -1) return '';
  let pathname = value.slice(index);
  const queryAt = pathname.indexOf('?');
  const search = queryAt === -1 ? '' : pathname.slice(queryAt);
  if (queryAt !== -1) pathname = pathname.slice(0, queryAt);
  const parsed = parseProxyPath(pathname);
  if (!parsed) return '';
  return targetUrl({ ...parsed, search });
}

export function originOf(url) {
  try {
    const parsed = new URL(url);
    return `${parsed.protocol}//${parsed.host}`;
  } catch {
    return '';
  }
}
