import { proxyRequest, sendError } from './proxy.js';
import { parseProxyPath, targetUrl } from './url.js';
import { shimHandler, composerHandler, toolbarHandler } from './ws.js';

/**
 * Where the server-side engine plugs into a worker.
 *
 * Mounted before the JSON body parser, because a proxied POST must reach the
 * site with its body untouched. The session is read from the path rather than
 * from `req.session`, which the later middleware would have set.
 *
 * Routes, all under the session so a session keeps its own jar and history:
 *
 *   /<config>/<session>/rw/_xsafe/shim.js     the in-page half
 *   /<config>/<session>/rw/_xsafe/open?url=…  entry point: redirect to canonical
 *   /<config>/<session>/rw/<scheme>/<host>/…  everything else is the site
 */
export function mountRewriteRoutes(app, { base, store, log = () => {}, blocklist = null }) {
  const pattern = new RegExp(`^${base}/([a-z0-9]{8,64})/rw(/|$)`);

  app.use((req, res, next) => {
    const match = pattern.exec(req.path);
    if (!match) return next();
    const hash = match[1];
    const session = store.active(hash);
    if (!session) {
      res.status(404).type('html').send(
        `<!doctype html><meta charset="utf-8"><title>xsafe — unknown session</title>` +
          `<body style="font:16px/1.5 system-ui;background:#0b0f14;color:#e6edf3;padding:3rem">` +
          `<h1 style="font-size:1.2rem">This session does not exist, or it was revoked.</h1></body>`,
      );
      return undefined;
    }

    // Our own responses must not inherit the COOP/COEP pair the worker sets for
    // the Ultraviolet path: a proxied page's own media and frames need to load.
    res.removeHeader('Cross-Origin-Embedder-Policy');
    res.removeHeader('Cross-Origin-Opener-Policy');

    const prefix = `${base}/${hash}/rw`;
    const rest = req.originalUrl.slice(req.originalUrl.indexOf(prefix) + prefix.length);

    if (rest.startsWith('/_xsafe/shim.js')) return shimHandler(req, res);
    if (rest.startsWith('/_xsafe/compose.js')) return composerHandler(req, res);
    if (rest.startsWith('/_xsafe/toolbar.js')) return toolbarHandler(req, res);

    if (rest.startsWith('/_xsafe/open')) {
      const url = new URL(req.originalUrl, 'http://xsafe.internal').searchParams.get('url') || '';
      const encoded = targetUrlFromInput(url);
      if (!encoded) return sendError(res, 400, 'That is not a URL I can proxy', url);
      res.writeHead(302, { location: `${prefix}${encoded}`, 'cache-control': 'no-store' });
      return res.end();
    }

    const queryAt = rest.indexOf('?');
    const pathname = queryAt === -1 ? rest : rest.slice(0, queryAt);
    const search = queryAt === -1 ? '' : rest.slice(queryAt);

    const parsed = parseProxyPath(`/rw${pathname}`);
    if (!parsed) {
      return sendError(res, 404, 'Not a proxied URL', `Path was ${pathname}`);
    }
    const target = targetUrl({ ...parsed, search });

    proxyRequest(req, res, { base, session, store, log, blocklist, target }).catch((err) => {
      log('rw_handler_error', { target, error: err.message });
      if (!res.headersSent) sendError(res, 500, 'The rewriting engine failed', err.message);
      else res.end();
    });
    return undefined;
  });
}

/** `example.com/x`, `https://example.com/x` -> `/https/example.com/x`. */
export function targetUrlFromInput(input) {
  const raw = String(input || '').trim();
  if (!raw) return '';
  let absolute = raw;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) {
    absolute = /^[a-z0-9-]+(\.[a-z0-9-]+)+(:\d+)?(\/|$)/i.test(raw) || /^localhost(:\d+)?(\/|$)/i.test(raw)
      ? `https://${raw}`
      : `https://duckduckgo.com/?q=${encodeURIComponent(raw)}`;
  }
  let url;
  try {
    url = new URL(absolute);
  } catch {
    return '';
  }
  const scheme = url.protocol.slice(0, -1);
  if (!['http', 'https'].includes(scheme)) return '';
  return `/${scheme}/${url.host}${url.pathname || '/'}${url.search}`;
}
