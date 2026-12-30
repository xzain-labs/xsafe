import { server as wisp, logging } from '@mercuryworkshop/wisp-js/server';

/**
 * Wisp transport for one config.
 *
 * `@mercuryworkshop/wisp-js` replaces `wisp-server-node`, which its own authors
 * deprecated for security and stability reasons. The server API is a documented
 * drop-in (`routeRequest`), and it adds the destination controls this project
 * needed anyway: a port whitelist and a hostname blacklist, so a session cannot
 * use the proxy to reach the host's own network or a cloud metadata endpoint.
 */

logging.set_level(logging.WARN);

function parsePorts(value) {
  const ports = String(value || '')
    .split(',')
    .map((entry) => Number(entry.trim()))
    .filter((port) => Number.isInteger(port) && port > 0 && port < 65536);
  return ports.length ? ports : [80, 443];
}

const allowPrivate = process.env.XSAFE_WISP_ALLOW_PRIVATE === '1';

// Everything a public proxy has no business reaching: loopback, RFC1918,
// link-local (which includes 169.254.169.254, the metadata service), and the
// unspecified address.
const PRIVATE_HOSTS = [
  /^localhost$/i,
  /^127\./,
  /^10\./,
  /^192\.168\./,
  /^172\.(1[6-9]|2\d|3[01])\./,
  /^169\.254\./,
  /^0\.0\.0\.0$/,
  /^\[?::1\]?$/,
  /^\[?f[cd][0-9a-f]{2}:/i,
];

wisp.options.port_whitelist = parsePorts(process.env.XSAFE_WISP_PORTS);
if (!allowPrivate) wisp.options.hostname_blacklist = PRIVATE_HOSTS;

/**
 * Destination rules for a worker: the private-range guard plus whatever the
 * blocklist holds. Wisp refuses the connection before any bytes are fetched, so
 * a blocked host never receives the request.
 */
export function destinationRules(blocklist) {
  if (!blocklist) return allowPrivate ? [] : [...PRIVATE_HOSTS];
  blocklist.reload();
  return allowPrivate ? [...blocklist.matchers] : [...PRIVATE_HOSTS, ...blocklist.matchers];
}

export function applyDestinationRules(blocklist) {
  if (!blocklist) return;
  wisp.options.hostname_blacklist = destinationRules(blocklist);
}

export const wispOptions = {
  ports: wisp.options.port_whitelist,
  allowPrivate,
};

function byteLength(chunk) {
  if (chunk == null) return 0;
  if (typeof chunk === 'string') return Buffer.byteLength(chunk);
  return chunk.length || 0;
}

/**
 * Every connection is attributed to a session because the session is part of
 * the WebSocket path: `/<config>/<session>/wisp/`. That gives per-session byte
 * accounting without looking inside the tunnel, which is opaque by design (the
 * destination TLS is terminated in the browser, not here).
 */
export function createWispHandler({ store, base, log = () => {}, maxConcurrent = 256, blocklist = null }) {
  const pattern = new RegExp(`^${base}/([a-z0-9]{8,64})/wisp/?$`);
  let concurrent = 0;

  /** Returns true when the request was a wisp upgrade for this store. */
  return function handleWisp(req, socket, head) {
    let pathname;
    try {
      pathname = new URL(req.url, 'http://xsafe.internal').pathname;
    } catch {
      socket.destroy();
      return true;
    }

    const match = pattern.exec(pathname);
    if (!match) return false;

    const hash = match[1];
    const session = store.active(hash);
    if (!session) {
      socket.destroy();
      return true;
    }
    if (concurrent >= maxConcurrent) {
      log('wisp_rejected_busy', { config: store.config, session: hash.slice(0, 6) });
      socket.destroy();
      return true;
    }

    // Cheap stat: an edited blocklist takes effect on the next connection.
    if (blocklist) applyDestinationRules(blocklist);

    concurrent += 1;
    store.recordConnection(hash);

    let bytesUp = 0;
    let bytesDown = 0;
    let pendingUp = 0;
    let pendingDown = 0;

    // Long-lived tunnels never close, so counters are flushed while the
    // connection is still open instead of only at the end.
    const flush = () => {
      if (!pendingUp && !pendingDown) return;
      store.recordBytes(hash, { bytesUp: pendingUp, bytesDown: pendingDown });
      pendingUp = 0;
      pendingDown = 0;
    };

    const flushTimer = setInterval(flush, 1000);
    if (typeof flushTimer.unref === 'function') flushTimer.unref();

    const originalWrite = socket.write.bind(socket);
    socket.write = (chunk, ...rest) => {
      const size = byteLength(chunk);
      bytesUp += size;
      pendingUp += size;
      if (pendingUp + pendingDown >= 32768) flush();
      return originalWrite(chunk, ...rest);
    };
    socket.on('data', (chunk) => {
      const size = byteLength(chunk);
      bytesDown += size;
      pendingDown += size;
      if (pendingUp + pendingDown >= 32768) flush();
    });
    socket.on('close', () => {
      concurrent -= 1;
      clearInterval(flushTimer);
      flush();
    });
    socket.on('error', () => {
      /* the close handler above does the accounting */
    });

    wisp.routeRequest(req, socket, head);
    return true;
  };
}

/** Convenience for a server that only serves one config. */
export function attachWisp(server, options) {
  const handle = createWispHandler(options);
  server.on('upgrade', (req, socket, head) => {
    if (!handle(req, socket, head)) socket.destroy();
  });
}
