import http from 'node:http';
import https from 'node:https';
import zlib from 'node:zlib';

import { CookieJar } from '../cookies.js';
import { isBlocked } from '../blocklist.js';
import { isMediaTarget, MEDIA_PASSTHROUGH_HEADERS } from './media.js';
import { rewriteCss } from './css.js';
import { injectShimOnly, rewriteHtml } from './html.js';
import { rewriteJs } from './js.js';
import { decodeProxyUrl, encodeWithBase, originOf, rewriteRef } from './url.js';

/**
 * The server-side half of the proxy: fetch upstream, then rewrite or stream.
 *
 * Nothing here runs in the browser. The page's HTML, CSS and JS are rewritten
 * on the way out; media is streamed with the client's Range header forwarded so
 * a video player gets its 206 and its byte ranges without the whole body being
 * buffered here.
 */

const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'host',
  'content-length',
  'cookie',
  'cookie2',
  'accept-encoding',
  'referer',
  'origin',
  'expect',
]);

/**
 * The policy every proxied document is served with.
 *
 * The proxy is the only way out of a rewritten page: every request the page
 * makes has to be a path we serve, so 'self' is exactly the set of URLs that
 * can work. Anything else is refused by the browser, whichever DOM API
 * produced it - setAttribute, innerHTML, a form's submit(), a CSS url() - so
 * the guarantee does not depend on the in-page shim noticing the request.
 *
 * Loosened deliberately, and why:
 *   'unsafe-inline'  pages ship inline <script>, <style> and style attributes;
 *   'unsafe-eval'    pages use eval, new Function and string timers;
 *   data: / blob:    inline images, fonts, media and blob-backed workers.
 * No host names and no wildcards: a URL that is not ours cannot be reached.
 */
const DOCUMENT_CSP = [
  "default-src 'self' data: blob:",
  "script-src 'self' 'unsafe-inline' 'unsafe-eval' data: blob:",
  "style-src 'self' 'unsafe-inline' data:",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  "media-src 'self' data: blob:",
  "connect-src 'self'",
  "frame-src 'self' data: blob:",
  "worker-src 'self' blob:",
  "child-src 'self' blob:",
  "manifest-src 'self'",
  "object-src 'self' data:",
  "form-action 'self'",
  "base-uri 'self'",
].join('; ');

// Headers that would either break our origin or leak the site's policy onto it.
const DROP_RESPONSE = [
  'content-security-policy',
  'content-security-policy-report-only',
  'x-frame-options',
  'cross-origin-opener-policy',
  'cross-origin-embedder-policy',
  'cross-origin-resource-policy',
  'cross-origin-opener-policy-report-only',
  'cross-origin-embedder-policy-report-only',
  'strict-transport-security',
  'permissions-policy',
  'feature-policy',
  'report-to',
  'reporting-endpoints',
  'nel',
  'alt-svc',
  'public-key-pins',
  'public-key-pins-report-only',
  'expect-ct',
  'clear-site-data',
  'set-cookie',
  'set-cookie2',
  'timing-allow-origin',
  'transfer-encoding',
  'connection',
  'keep-alive',
];

const TEXT_HTML = /^(?:text\/html|application\/xhtml\+xml)/i;
const TEXT_CSS = /^text\/css/i;
const TEXT_JS = /^(?:application\/(?:x-)?javascript|text\/javascript|application\/ecmascript|application\/module)/i;
const TEXT_MANIFEST = /^application\/manifest\+json/i;

const REWRITE_LIMIT = 16 * 1024 * 1024;
const BODY_LIMIT = 64 * 1024 * 1024;

const CHARSET_ALIASES = {
  'iso-8859-1': 'windows-1252',
  latin1: 'windows-1252',
  'us-ascii': 'windows-1252',
  ascii: 'windows-1252',
};

function charsetOf(contentType, buffer) {
  const header = /charset=["']?([\w.:-]+)/i.exec(contentType || '');
  if (header) return CHARSET_ALIASES[header[1].toLowerCase()] || header[1].toLowerCase();
  const head = buffer.subarray(0, 2048).toString('latin1');
  const meta = /<meta[^>]+charset=["']?([\w.:-]+)/i.exec(head);
  if (meta) return CHARSET_ALIASES[meta[1].toLowerCase()] || meta[1].toLowerCase();
  return 'utf-8';
}

function decodeText(buffer, charset) {
  try {
    return new TextDecoder(charset, { fatal: false }).decode(buffer);
  } catch {
    return buffer.toString('utf8');
  }
}

function decompress(buffer, encoding) {
  const value = String(encoding || '').toLowerCase().trim();
  if (!value || value === 'identity') return buffer;
  try {
    if (value === 'gzip' || value === 'x-gzip') return zlib.gunzipSync(buffer);
    if (value === 'deflate') {
      try {
        return zlib.inflateSync(buffer);
      } catch {
        return zlib.inflateRawSync(buffer);
      }
    }
    if (value === 'br') return zlib.brotliDecompressSync(buffer);
  } catch {
    return null;
  }
  return null;
}

function readAll(stream, cap) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let done = false;
    stream.on('data', (chunk) => {
      if (done) return;
      size += chunk.length;
      if (size > cap) {
        done = true;
        resolve({ tooLarge: true });
        stream.destroy();
        return;
      }
      chunks.push(chunk);
    });
    stream.on('end', () => {
      if (done) return;
      done = true;
      resolve({ buffer: Buffer.concat(chunks) });
    });
    stream.on('error', (err) => {
      if (done) return;
      done = true;
      reject(err);
    });
  });
}

/**
 * A web app manifest is JSON, and its icon paths are resolved against the
 * manifest's own URL. Left alone, the browser asks our origin for
 * `/favicon-192x192.png` and gets a 404.
 */
function rewriteManifest(text, base, pageUrl) {
  let doc;
  try {
    doc = JSON.parse(text);
  } catch {
    return null;
  }
  const fix = (value) => (typeof value === 'string' ? rewriteRef(pageUrl, value, base) || value : value);
  if (doc && typeof doc === 'object') {
    for (const key of ['start_url', 'scope', 'id']) if (key in doc) doc[key] = fix(doc[key]);
    for (const list of ['icons', 'screenshots', 'shortcuts']) {
      if (!Array.isArray(doc[list])) continue;
      for (const entry of doc[list]) {
        if (entry && typeof entry === 'object' && typeof entry.src === 'string') entry.src = fix(entry.src);
        if (entry && Array.isArray(entry.icons)) {
          for (const icon of entry.icons) if (icon && typeof icon.src === 'string') icon.src = fix(icon.src);
        }
      }
    }
  }
  return JSON.stringify(doc);
}

function rewriteLinkHeader(value, pageUrl, base) {
  return String(value)
    .split(/,\s*(?=<)/)
    .map((part) =>
      part.replace(/<([^>]+)>/, (whole, url) => {
        const rewritten = rewriteRef(pageUrl, url, base);
        return rewritten ? `<${rewritten}>` : whole;
      }),
    )
    .join(', ');
}

function rewriteRefreshHeader(value, pageUrl, base) {
  const match = /^(\s*[\d.]+\s*;\s*url\s*=\s*)(['"]?)([^'"]+)\2(.*)$/i.exec(String(value));
  if (!match) return null;
  const rewritten = rewriteRef(pageUrl, match[3], base);
  return rewritten ? `${match[1]}${match[2]}${rewritten}${match[2]}${match[4]}` : null;
}

function upstreamRequest({ method, url, headers, body, timeoutMs = 120000 }) {
  return new Promise((resolve, reject) => {
    let parsed;
    try {
      parsed = new URL(url);
    } catch (err) {
      reject(err);
      return;
    }
    const transport = parsed.protocol === 'https:' ? https : http;
    const request = transport.request(
      {
        protocol: parsed.protocol,
        hostname: parsed.hostname,
        port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
        path: `${parsed.pathname}${parsed.search}`,
        method,
        headers,
        timeout: timeoutMs,
      },
      (response) => resolve({ response, request }),
    );
    request.on('timeout', () => request.destroy(new Error('upstream timeout')));
    request.on('error', reject);
    if (body && body.length) request.write(body);
    request.end();
  });
}

function sendError(res, status, title, detail = '') {
  if (res.headersSent) {
    res.end();
    return;
  }
  res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
  res.end(
    `<!doctype html><meta charset="utf-8"><title>xsafe — ${title}</title>` +
      `<body style="font:16px/1.5 system-ui;background:#0b0f14;color:#e6edf3;padding:3rem;max-width:46rem;margin:auto">` +
      `<h1 style="font-size:1.25rem">${title}</h1>` +
      (detail ? `<p style="color:#9aa7b4">${detail.replace(/[<>&]/g, '')}</p>` : '') +
      `<p style="color:#6e7b8b;font-size:.9rem">xsafe server-side engine</p></body>`,
  );
}

/**
 * One proxied request, start to finish.
 *
 * `res` is the client's response. The upstream response is either rewritten in
 * full (text documents we have to change) or piped straight through (media,
 * images, fonts, and anything else whose bytes are already correct).
 */
/**
 * The cookie that lets the router fallback place a request that carries no
 * referer (a bare shortcut path, a link opened in a new tab).
 *
 * The value is a bearer credential: whoever has it can use the session. So:
 * - HttpOnly, because only the server reads it. The page never needs it: the
 *   session is already in its URL, and the shim reports the site's cookies,
 *   not this one.
 * - Secure only when the response is arriving over https. Setting it
 *   unconditionally would mean the cookie is never stored on the plain-http
 *   localhost the engine is tested on, and the shortcut would silently stop
 *   working there.
 * - Path=/, because the whole point is a request for a path that does not
 *   name a session (/google.com). A narrower path would never see it.
 * - SameSite=Lax: it rides a top-level navigation, which is exactly the case
 *   it exists for, and stays off cross-site subresource requests.
 * - Seven days, not thirty. It is a credential, and it is not the durable
 *   carrier of the session: the URL is. A week keeps the shortcut useful
 *   without keeping a lifted cookie alive for a month.
 */
/** The origin a storage entry belongs to: scheme + host, no path. */
function originOfTarget(target) {
  try {
    const url = new URL(target);
    return `${url.protocol}//${url.host}`;
  } catch {
    return '';
  }
}

/**
 * The site this session was last looking at. A navigation with no referer (a
 * link opened in a new tab, a script's relative path) still has to land on the
 * right site, and the path alone cannot say which site it belongs to.
 */
export function siteCookieHeader({ target, secure = false }) {
  const origin = originOfTarget(target);
  const parts = [`xsafe_site=${origin}`, 'Path=/', 'HttpOnly', 'SameSite=Lax', 'Max-Age=604800'];
  if (secure) parts.push('Secure');
  return parts.join('; ');
}

export function sessionCookieHeader({ config, hash, secure = false }) {
  const parts = [`xsafe_session=${config}/${hash}`, 'Path=/', 'HttpOnly', 'SameSite=Lax', 'Max-Age=604800'];
  if (secure) parts.push('Secure');
  return parts.join('; ');
}

export async function proxyRequest(req, res, { base, session, store, log = () => {}, blocklist = null, target }) {
  const started = Date.now();
  // Every path we hand back carries the session, so one session's links cannot
  // land in another session's jar.
  const siteBase = `${base}/${session.hash}`;
  const jar = CookieJar.from(store.get(session.hash)?.cookies || []);

  if (blocklist) {
    blocklist.reload();
    const matched = isBlocked(new URL(target).hostname, blocklist.domains) ? new URL(target).hostname : '';
    if (matched) {
      store.addBlocked(session.hash, 1);
      return sendError(res, 403, 'Blocked by the xsafe ad blocker', `${matched} is on the session blocklist.`);
    }
  }

  // Media is decided before the request goes out: a media host must be asked
  // for identity bytes, or a range refers to compressed bytes and the player's
  // content-length and content-range no longer describe the media.
  const mediaTarget = isMediaTarget(target);

  const headers = {};
  for (const [name, value] of Object.entries(req.headers)) {
    const key = name.toLowerCase();
    if (HOP_BY_HOP.has(key)) continue;
    if (key.startsWith('sec-')) continue;
    if (key.startsWith('x-xsafe')) continue;
    if (key === 'if-none-match' || key === 'if-modified-since') {
      headers[key] = value;
      continue;
    }
    headers[key] = value;
  }
  headers['accept-encoding'] = mediaTarget ? 'identity' : 'gzip, deflate, br';
  headers['user-agent'] = req.headers['user-agent'] || 'Mozilla/5.0 (X11; Linux x86_64) xsafe/0.1';
  const cookieHeader = jar.header(target);
  if (cookieHeader) headers.cookie = cookieHeader;
  const referer = decodeProxyUrl(req.headers.referer || '');
  if (referer) headers.referer = referer;
  const origin = decodeProxyUrl(req.headers.origin || '');
  if (origin) headers.origin = originOf(origin) || origin;


  let body = null;
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    try {
      const read = await readAll(req, BODY_LIMIT);
      body = read.buffer || null;
      if (read.tooLarge) return sendError(res, 413, 'Request body too large');
    } catch (err) {
      return sendError(res, 400, 'Could not read the request body', err.message);
    }
    if (body && body.length) headers['content-length'] = String(body.length);
  }

  let upstream;
  try {
    upstream = await upstreamRequest({ method: req.method, url: target, headers, body });
  } catch (err) {
    log('rw_upstream_error', { target, error: err.message });
    return sendError(res, 502, 'The site did not answer', err.message);
  }

  const response = upstream.response;
  const status = response.statusCode || 502;

  if (response.headers['set-cookie']) {
    jar.addSetCookie(response.headers['set-cookie'], target);
    store.setCookies(session.hash, jar.toJSON());
  }

  const outHeaders = {};
  for (const [name, value] of Object.entries(response.headers)) {
    const key = name.toLowerCase();
    if (DROP_RESPONSE.includes(key)) continue;
    if (key.startsWith('access-control-')) continue;
    outHeaders[key] = value;
  }

  if (response.headers.location) {
    const rewritten = rewriteRef(target, response.headers.location, siteBase) || response.headers.location;
    outHeaders.location = rewritten;
  }
  if (response.headers['content-location']) {
    outHeaders['content-location'] =
      rewriteRef(target, response.headers['content-location'], siteBase) || response.headers['content-location'];
  }
  if (response.headers.link) outHeaders.link = rewriteLinkHeader(response.headers.link, target, siteBase);
  if (response.headers.refresh) {
    const rewritten = rewriteRefreshHeader(response.headers.refresh, target, siteBase);
    if (rewritten) outHeaders.refresh = rewritten;
    else delete outHeaders.refresh;
  }

  const contentType = String(response.headers['content-type'] || '');
  const isHtml = TEXT_HTML.test(contentType);
  const isCss = TEXT_CSS.test(contentType);
  const isJs = TEXT_JS.test(contentType);
  const isManifest = TEXT_MANIFEST.test(contentType) || /\/manifest\.(?:json|webmanifest)$/i.test(new URL(target).pathname);
  const declaredLength = Number(response.headers['content-length'] || 0);
  const tooLargeToRewrite = declaredLength > REWRITE_LIMIT;
  // A media host is never rewritten, whatever its content type says: a player's
  // bytes and its signed query string are the request.
  const media = mediaTarget;
  const needsRewrite = !media && (isHtml || isCss || isJs || isManifest) && !tooLargeToRewrite;
  if (media) {
    for (const name of MEDIA_PASSTHROUGH_HEADERS) {
      if (response.headers[name] !== undefined) outHeaders[name] = response.headers[name];
    }
  }

  if (req.method === 'HEAD' || status === 204 || status === 304) {
    res.writeHead(status, outHeaders);
    res.end();
    response.resume();
    store.touch(session.hash, { host: new URL(target).hostname });
    return undefined;
  }

  if (isHtml && req.method === 'GET') {
    store.addHistory(session.hash, { url: target, source: 'server' });
  }
  store.touch(session.hash, { host: new URL(target).hostname });

  if (!needsRewrite) {
    // Stream: media, images, fonts, JSON, everything binary. Ranges go straight
    // through, and so does the body, chunk by chunk.
    res.writeHead(status, outHeaders);
    let bytes = 0;
    response.on('data', (chunk) => {
      bytes += chunk.length;
    });
    response.on('end', () => {
      store.recordBytes(session.hash, { bytesDown: bytes });
      log('rw_stream', { target, status, bytes, ms: Date.now() - started });
    });
    response.pipe(res);
    response.on('error', () => res.destroy());
    return undefined;
  }

  let read;
  try {
    read = await readAll(response, REWRITE_LIMIT);
  } catch (err) {
    return sendError(res, 502, 'The site stopped sending', err.message);
  }
  if (read.tooLarge) {
    // A body with no declared length that blew past the cap: say so rather than
    // hand the browser a truncated document.
    log('rw_rewrite_overflow', { target, cap: REWRITE_LIMIT });
    return sendError(res, 502, 'The page is too large to rewrite', `${target} exceeded ${REWRITE_LIMIT} bytes with no declared length.`);
  }

  const raw = read.buffer;
  const decompressed = decompress(raw, response.headers['content-encoding']);
  if (!decompressed) {
    res.writeHead(status, outHeaders);
    return res.end(raw);
  }
  const charset = charsetOf(contentType, decompressed);
  const text = decodeText(decompressed, charset);

  // The request's own origin, so a rewritten URL inside a script stays an
  // absolute URL: page code hands those strings to `new URL(…)`, and a relative
  // path there throws and takes the module down with it.
  const selfOrigin = `${req.headers['x-forwarded-proto'] || req.protocol || 'http'}://${req.headers.host || ''}`;

  let output;
  try {
    if (isHtml) {
      output =
        process.env.XSAFE_RW_HTML === 'passthrough'
          ? injectShimOnly(text, { base: siteBase, pageUrl: target, cookies: jar.matching(target) })
          : rewriteHtml(text, { base: siteBase, pageUrl: target, cookies: jar.matching(target), selfOrigin });
    }
    else if (isCss) output = rewriteCss(text, { baseUrl: target, base: siteBase });
    else if (isManifest) output = rewriteManifest(text, siteBase, target) ?? text;
    else output = rewriteJs(text, { base: siteBase, pageUrl: target, selfOrigin });
  } catch (err) {
    log('rw_rewrite_error', { target, error: err.message });
    output = text;
  }

  const buffer = Buffer.from(output, 'utf8');
  delete outHeaders['content-encoding'];
  outHeaders['content-type'] = isHtml
    ? 'text/html; charset=utf-8'
    : isCss
      ? 'text/css; charset=utf-8'
      : `${contentType.split(';')[0]}; charset=utf-8`;
  outHeaders['content-length'] = String(buffer.length);
  outHeaders['cache-control'] = outHeaders['cache-control'] || 'no-cache';

  // A bare shortcut path (`/google.com`) or a link opened in a new tab arrives
  // with no referer, so the router cannot tell whose request it is. This cookie
  // is that answer: it names the session, and the router's fallback reads it.
  if (isHtml) {
    // The site's own policy is dropped above; ours is the one that has to hold,
    // and it has to hold on every document we serve.
    outHeaders['content-security-policy'] = DOCUMENT_CSP;
    const configId = String(base || '').replace(/^\//, '').split('/')[0];
    if (configId) {
      outHeaders['set-cookie'] = [
        sessionCookieHeader({
          config: configId,
          hash: session.hash,
          secure: selfOrigin.startsWith('https:'),
        }),
        siteCookieHeader({ target, secure: selfOrigin.startsWith('https:') }),
      ];
    }
  }
  store.recordBytes(session.hash, { bytesDown: buffer.length });
  log('rw_rewrite', { target, status, kind: isHtml ? 'html' : isCss ? 'css' : 'js', in: decompressed.length, out: buffer.length, ms: Date.now() - started });
  res.writeHead(status, outHeaders);
  res.end(buffer);
  return undefined;
}

export { sendError, encodeWithBase };
