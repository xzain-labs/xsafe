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

export function originFallback({ base = '', store, log = () => {} }) {
  const prefix = base ? escapeRegex(base) : '/[a-z0-9][a-z0-9-]{0,39}';
  const pattern = new RegExp(`(${prefix})/([a-z0-9]{8,64})/rw/([a-z]+)/([^/?#]+)`);

  // A path that is already a proxied path must never be re-prefixed: that is a
  // redirect loop, and it is what put every stylesheet into one. Our own
  // endpoints are left alone for the same reason.
  // Anything that already names a session belongs to the app that serves it:
  // a proxied path, or one of the session's own endpoints such as _cookies.
  const sessionScoped = /\/[a-z0-9][a-z0-9-]{0,39}\/[a-z0-9]{8,64}(?:\/|$)/;
  const ours = /^\/(?:api|health|favicon\.ico|uv|rw|dashboard)(?:\/|$)/;

  return function originFallbackHandler(req, res, next) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return next();
    if (ours.test(req.path)) return next();
    if (sessionScoped.test(req.path)) return next();

    const referer = String(req.headers.referer || '');
    if (!referer) return next();
    const match = pattern.exec(referer);
    if (!match) return next();

    const [, matchedBase, hash, scheme, host] = match;
    if (!store.active(hash)) return next();

    const location = `${matchedBase}/${hash}/rw/${scheme}/${host}${req.originalUrl}`;
    log('rw_origin_fallback', { from: req.originalUrl.slice(0, 120), to: location.slice(0, 180) });
    res.writeHead(302, { location, 'cache-control': 'no-store' });
    return res.end();
  };
}
