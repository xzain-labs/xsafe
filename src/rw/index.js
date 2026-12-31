import { mountRewriteRoutes } from './routes.js';

export { mountRewriteRoutes };
export { proxyRequest } from './proxy.js';
export { rewriteHtml } from './html.js';
export { rewriteCss } from './css.js';
export { rewriteJs } from './js.js';
export { encodeUrl, encodeWithBase, parseProxyPath, rewriteRef, targetUrl } from './url.js';
export { createRewriteWsHandler, shimHandler } from './ws.js';
export { originFallback, bareTarget, isNavigation } from './fallback.js';

/** On by default: this path sits beside the Ultraviolet one and replaces nothing. */
export function rewriteEnabled() {
  return process.env.XSAFE_REWRITE !== '0';
}

export { mountRewriteRoutes as mountRewrite };
