/**
 * The last-resort route for URLs a page built against our origin by accident.
 *
 * Scripts that do not go through the shim (a worker, an inline handler, a
 * library that reads `document.baseURI`) sometimes request a path like
 * `/pimg/…` from *our* origin instead of the site's. The request still carries
 * the page it came from, so the referrer says which site and which session it
 * belongs to: redirect the path onto that session's proxy path instead of
 * answering 404.
 *
 * A request with no proxied referrer is left alone, so this cannot be used to
 * reach anything the session could not already reach.
 */

function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function originFallback({ base = '', store, log = () => {}, config = '' }) {
  const prefix = base ? escapeRegex(base) : '/[a-z0-9][a-z0-9-]{0,39}';
  const pattern = new RegExp(`(${prefix})/([a-z0-9]{8,64})/rw/([a-z]+)/([^/?#]+)`);

  // A path that is already a proxied path must never be re-prefixed: that is a
  // redirect loop, and it is what put every stylesheet into one. Our own
  // endpoints are left alone for the same reason.
  // Anything that already names a session belongs to the app that serves it:
  // a proxied path, or one of the session's own endpoints such as _cookies.
  const sessionScoped = /\/[a-z0-9][a-z0-9-]{0,39}\/[a-z0-9]{8,64}(?:\/|$)/;
  const ours = /^\/(?:api|health|favicon\.ico|uv|rw|dashboard)(?:\/|$)/;

  // A bare shortcut (`/google.com`) and a link opened in a new tab carry no
  // referer, so the session is read from the cookie the engine sets on every
  // proxied document instead. Without it the request has no session at all and
  // could only 404.
  const SESSION_COOKIE = 'xsafe_session';

  function cookieSession(req) {
    const header = String(req.headers.cookie || '');
    for (const part of header.split(';')) {
      const at = part.indexOf('=');
      if (at === -1) continue;
      if (part.slice(0, at).trim() !== SESSION_COOKIE) continue;
      const value = part.slice(at + 1).trim();
      const slash = value.indexOf('/');
      if (slash <= 0) return null;
      return { config: value.slice(0, slash), hash: value.slice(slash + 1) };
    }
    return null;
  }

  /** `/google.com/watch?v=1` -> `https/google.com/watch?v=1`, or null. */
  function bareTarget(url) {
    const [pathPart, ...rest] = String(url || '').split('?');
    const search = rest.length ? `?${rest.join('?')}` : '';
    const segments = pathPart.split('/').filter(Boolean);
    if (!segments.length) return null;
    const host = segments[0];
    if (!/^[a-z0-9.-]+(?::\d+)?$/i.test(host)) return null;
    if (!host.includes('.') && host !== 'localhost' && !host.includes(':')) return null;
    const restPath = segments.length > 1 ? `/${segments.slice(1).join('/')}` : '';
    return { scheme: 'https', host, path: restPath, search };
  }

  return function originFallbackHandler(req, res, next) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return next();
    if (ours.test(req.path)) return next();
    if (sessionScoped.test(req.path)) return next();

    const referer = String(req.headers.referer || '');
    const match = referer ? pattern.exec(referer) : null;

    if (match) {
      const [, matchedBase, hash, scheme, host] = match;
      if (!store.active(hash)) return next();

      const location = `${matchedBase}/${hash}/rw/${scheme}/${host}${req.originalUrl}`;
      log('rw_origin_fallback', { from: req.originalUrl.slice(0, 120), to: location.slice(0, 180) });
      res.writeHead(302, { location, 'cache-control': 'no-store' });
      return res.end();
    }

    // No usable referer: a shortcut path or a link opened in a new tab. The
    // session cookie says whose request this is.
    const session = cookieSession(req);
    if (!session || !store.active(session.hash)) return next();
    if (config && session.config && session.config !== config) return next();
    const target = bareTarget(req.originalUrl);
    if (!target) return next();

    const location = `${base || `/${session.config}`}/${session.hash}/rw/${target.scheme}/${target.host}${target.path}${target.search}`;
    log('rw_cookie_fallback', { from: req.originalUrl.slice(0, 120), to: location.slice(0, 180) });
    res.writeHead(302, { location, 'cache-control': 'no-store' });
    return res.end();
  };
}
