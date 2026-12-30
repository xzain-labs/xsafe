import wisp from 'wisp-server-node';

function byteLength(chunk) {
  if (chunk == null) return 0;
  if (typeof chunk === 'string') return Buffer.byteLength(chunk);
  return chunk.length || 0;
}

/**
 * Wisp upgrade handling for one config worker.
 *
 * Every connection is attributed to a session because the session is part of
 * the WebSocket path: `/<config>/<session>/wisp/`. That gives per-session byte
 * accounting without looking inside the tunnel, which is opaque by design (the
 * destination TLS is terminated in the browser, not here).
 */
export function createWispHandler({ store, base, log = () => {}, maxConcurrent = 256 }) {
  const pattern = new RegExp(`^${base}/([a-z0-9]{8,64})/wisp/?$`);
  let concurrent = 0;

  /** Returns true when the request was a wisp upgrade for this store. */
  return function handleWisp(req, socket, head) {
    let pathname;
    try {
      pathname = new URL(req.url, 'http://xsafe.internal').pathname;
    } catch {
      socket.destroy();
      return;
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
