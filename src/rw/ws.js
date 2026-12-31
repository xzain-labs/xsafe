import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { CookieJar } from '../cookies.js';
import { parseProxyPath, targetUrl } from './url.js';

/**
 * WebSocket proxying for the server-side engine.
 *
 * A page rewritten by us asks for `wss://site.example/socket`. The shim maps
 * that onto our path, and this handler opens the real TLS connection upstream,
 * forwards the handshake, and then gets out of the way: bytes are piped in both
 * directions and never parsed.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const publicDir = path.resolve(here, '..', '..', 'public');

const SKIP_REQUEST = new Set(['host', 'connection', 'upgrade', 'origin', 'cookie', 'sec-websocket-key', 'sec-websocket-version', 'sec-websocket-extensions', 'sec-websocket-protocol']);

export function createRewriteWsHandler({ base, store, log = () => {} }) {
  return function handleRewriteWs(req, socket, head) {
    let url;
    try {
      url = new URL(req.url, 'http://xsafe.internal');
    } catch {
      return false;
    }
    const pattern = new RegExp(`^${base}/([a-z0-9]{8,64})/rw/(wss?)/`);
    const match = pattern.exec(url.pathname);
    if (!match) return false;

    const hash = match[1];
    const session = store.active(hash);
    if (!session) {
      socket.destroy();
      return true;
    }
    const parsed = parseProxyPath(`/rw/${match[2]}/${url.pathname.slice(match[0].length)}`);
    if (!parsed) {
      socket.destroy();
      return true;
    }
    const target = targetUrl({ ...parsed, search: url.search });
    const secure = parsed.scheme === 'wss';
    const hostname = parsed.host.replace(/:\d+$/, '');
    const port = Number(parsed.host.match(/:(\d+)$/)?.[1] || (secure ? 443 : 80));

    const headers = {};
    for (const [name, value] of Object.entries(req.headers)) {
      if (SKIP_REQUEST.has(name.toLowerCase())) continue;
      headers[name] = value;
    }
    headers.host = parsed.host;
    headers.connection = 'Upgrade';
    headers.upgrade = 'websocket';
    headers['sec-websocket-key'] = req.headers['sec-websocket-key'];
    headers['sec-websocket-version'] = req.headers['sec-websocket-version'] || '13';
    if (req.headers['sec-websocket-extensions']) headers['sec-websocket-extensions'] = req.headers['sec-websocket-extensions'];
    if (req.headers['sec-websocket-protocol']) headers['sec-websocket-protocol'] = req.headers['sec-websocket-protocol'];
    const jar = CookieJar.from(store.get(hash)?.cookies || []);
    const cookie = jar.header(target);
    if (cookie) headers.cookie = cookie;

    const transport = secure ? https : http;
    const upstream = transport.request({
      hostname,
      port,
      path: `${parsed.path}${url.search}`,
      method: 'GET',
      headers,
      servername: secure && !net.isIP(hostname) ? hostname : undefined,
    });

    upstream.on('upgrade', (response, upstreamSocket, upstreamHead) => {
      const lines = [`HTTP/1.1 101 Switching Protocols`];
      for (let i = 0; i < response.rawHeaders.length; i += 2) {
        lines.push(`${response.rawHeaders[i]}: ${response.rawHeaders[i + 1]}`);
      }
      socket.write(`${lines.join('\r\n')}\r\n\r\n`);
      if (upstreamHead && upstreamHead.length) socket.write(upstreamHead);
      if (head && head.length) upstreamSocket.write(head);
      upstreamSocket.pipe(socket);
      socket.pipe(upstreamSocket);
      const close = () => {
        upstreamSocket.destroy();
        socket.destroy();
      };
      upstreamSocket.on('error', close);
      socket.on('error', close);
      upstreamSocket.on('close', close);
      socket.on('close', close);
      log('rw_ws_open', { target, session: hash.slice(0, 6) });
    });

    upstream.on('response', (response) => {
      // Not a 101: pass the answer through and close.
      const lines = [`HTTP/1.1 ${response.statusCode} ${response.statusMessage || ''}`];
      for (let i = 0; i < response.rawHeaders.length; i += 2) {
        lines.push(`${response.rawHeaders[i]}: ${response.rawHeaders[i + 1]}`);
      }
      socket.write(`${lines.join('\r\n')}\r\n\r\n`);
      response.pipe(socket);
      log('rw_ws_refused', { target, status: response.statusCode });
    });

    upstream.on('error', (err) => {
      log('rw_ws_error', { target, error: err.message });
      socket.destroy();
    });
    upstream.end();
    return true;
  };
}

/** Serve the shared URL composer. */
export function composerHandler(req, res) {
  try {
    const code = fs.readFileSync(path.join(publicDir, 'rw', 'compose.js'), 'utf8');
    res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8', 'cache-control': 'no-cache' });
    res.end(code);
  } catch (err) {
    res.writeHead(500, { 'content-type': 'text/plain' });
    res.end(`composer missing: ${err.message}`);
  }
}

/** Serve the toolbar injected into rewritten pages. */
export function toolbarHandler(req, res) {
  try {
    const code = fs.readFileSync(path.join(publicDir, 'rw', 'toolbar.js'), 'utf8');
    res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8', 'cache-control': 'no-cache' });
    res.end(code);
  } catch (err) {
    res.writeHead(500, { 'content-type': 'text/plain' });
    res.end(`toolbar missing: ${err.message}`);
  }
}

/** Serve the in-page shim. Read per request so an edit needs no restart. */
export function shimHandler(req, res) {
  try {
    const code = fs.readFileSync(path.join(publicDir, 'rw', 'shim.js'), 'utf8');
    res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8', 'cache-control': 'no-cache' });
    res.end(code);
  } catch (err) {
    res.writeHead(500, { 'content-type': 'text/plain' });
    res.end(`shim missing: ${err.message}`);
  }
}

export { tls };
