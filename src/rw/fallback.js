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

  return function originFallbackHandler(req, res, next) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return next();
    if (req.path === '/favicon.ico') return next();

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
