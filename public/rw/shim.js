/*
 * xsafe server-side rewriting: the in-page half.
 *
 * The server rewrote the document, so the browser's own URLs already point at
 * us. This script covers what only exists at runtime: URLs that scripts compute
 * or assign, WebSocket and worker targets, and the identity questions a page
 * asks about its own origin (document.domain, location.host, document.cookie).
 *
 * It is a normal page script. There is no service worker anywhere in this path.
 */
(function () {
  var cfg = window.__xsafe || {};
  if (!cfg.base) return;
  var base = cfg.base;
  var route = base + '/rw/';
  var pageUrl = cfg.page || location.href;
  var skipped = String(cfg.skip || '').split(',');

  function skip(name) {
    return skipped.indexOf(name) !== -1;
  }
  var selfOrigin = location.origin;

  function targetUrl() {
    return pageUrl;
  }

  function proxyFor(absolute) {
    // One composer for the whole codebase: the shared one when the page loaded
    // it, this copy otherwise. Both emit /<config>/<session>/rw/<scheme>/<host>.
    var compose = window.__xsafeCompose;
    if (compose && typeof compose.rwPath === 'function') {
      // cfg.base is the session base (/<config>/<session>); the composer wants
      // the two halves separately.
      var sessionId = sessionOf(base);
      var configBase = sessionId ? base.slice(0, base.length - sessionId.length - 1) : base;
      var composed = compose.rwPath(configBase, sessionId, absolute);
      if (composed) return selfOrigin + composed;
    }
    var url = new URL(absolute);
    var scheme = url.protocol.slice(0, -1);
    return selfOrigin + route + scheme + '/' + url.host + url.pathname + url.search;
  }

  function sessionOf(sessionBase) {
    var parts = String(sessionBase || '').split('/').filter(Boolean);
    return parts[parts.length - 1] || '';
  }

  /** Any URL a script hands us -> the URL we should actually request. */
  function toProxy(input) {
    if (input == null) return input;
    if (typeof input !== 'string') {
      if (typeof URL !== 'undefined' && input instanceof URL) input = input.href;
      else if (input && typeof input.url === 'string') input = input.url;
      else return input;
    }
    var trimmed = input.trim();
    if (!trimmed) return input;
    if (/^(?:javascript|mailto|tel|sms|data|blob|about):/i.test(trimmed)) return input;
    // Already one of ours: a path we generated, absolute or site-relative.
    if (trimmed.indexOf(route) === 0) return selfOrigin + trimmed;
    if (trimmed.indexOf(selfOrigin + route) === 0) return trimmed;
    var url;
    try {
      url = new URL(trimmed, targetUrl());
    } catch (error) {
      return input;
    }
    if (url.origin === selfOrigin) {
      // Already ours, our own session endpoints, or a path that meant the site
      // but resolved against us.
      if (url.pathname.indexOf(route) === 0) return url.href;
      if (url.pathname.indexOf(base + '/') === 0) return url.href;
      return proxyFor(new URL(url.pathname + url.search, targetUrl()).href);
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:' && url.protocol !== 'ws:' && url.protocol !== 'wss:') {
      return input;
    }
    return proxyFor(url.href);
  }

  /** The site's own URL for one of ours. */
  function toTarget(input) {
    if (typeof input !== 'string') return input;
    var url;
    try {
      url = new URL(input, location.href);
    } catch (error) {
      return input;
    }
    if (url.origin !== selfOrigin) return url.href;
    // Our own session endpoints (/_blocker, /_cookies, /_history) are not site
    // paths: they belong to the app that serves them and must go through as
    // written, or the toolbar's blocker call turns into a request for the site.
    if (url.pathname.indexOf(base + '/') === 0) return url.href;
    if (url.pathname.indexOf(route) !== 0) {
      // A root-relative URL on the site's own origin.
      return new URL(url.pathname + url.search + url.hash, targetUrl()).href;
    }
    var rest = url.pathname.slice(route.length);
    var slash = rest.indexOf('/');
    var scheme = slash === -1 ? rest : rest.slice(0, slash);
    var after = slash === -1 ? '' : rest.slice(slash + 1);
    var pathStart = after.indexOf('/');
    var host = pathStart === -1 ? after : after.slice(0, pathStart);
    var path = pathStart === -1 ? '/' : after.slice(pathStart);
    return scheme + '://' + host + path + url.search + url.hash;
  }

  function wsUrl(input) {
    var proxied = toProxy(input);
    if (typeof proxied !== 'string') return proxied;
    return proxied.replace(/^http/, 'ws');
  }

  /**
   * A URL that lives in our own proxy space. Everything the page asks for has
   * to end up here; a request that does not is one that leaves the proxy, so it
   * is refused rather than sent.
   */
  function isProxySpace(value) {
    if (typeof value !== 'string' || !value) return false;
    if (value.indexOf(selfOrigin + route) === 0) return true;
    if (value.indexOf(selfOrigin + base + '/') === 0) return true;
    return false;
  }

  /** Schemes the browser answers itself: they never touch the network. */
  function isLocalScheme(value) {
    return typeof value === 'string' && /^(?:data|blob|about|javascript|mailto|tel|sms):/i.test(value);
  }

  /**
   * The URL a page-supplied request should actually use, or null when it cannot
   * be routed. A null here means the request fails; it never means the original
   * target goes out unproxied.
   */
  function routed(value) {
    var proxied;
    try {
      proxied = toProxy(value);
    } catch (error) {
      return null;
    }
    if (typeof proxied !== 'string' || !proxied) return null;
    if (isLocalScheme(proxied)) return proxied;
    if (isProxySpace(proxied)) return proxied;
    return null;
  }

  /** Route a value and navigate this frame; a value we cannot serve is dropped. */
  function navigate(value) {
    var target = routed(value);
    if (!target) return;
    location.href = target;
  }

  /** The same, for another same-origin frame (top / parent). */
  function navigateFrame(frame, value) {
    var target = routed(value);
    if (!target) return;
    try {
      frame.location.href = target;
    } catch (error) {
      /* a frame we cannot reach: nothing safe to do */
    }
  }

  var xsafe = {
    base: base,
    navigate: navigate,
    navigateFrame: navigateFrame,
    route: route,
    page: pageUrl,
    toProxy: toProxy,
    toTarget: toTarget,
    ws: wsUrl,
  };
  window.__xsafe = xsafe;

  // ---- network APIs ------------------------------------------------------

  if (window.fetch) {
    var realFetch = window.fetch.bind(window);
    var streamBodyLimit = 8 * 1024 * 1024;

    function refuse(message) {
      return Promise.reject(new TypeError('xsafe: ' + message));
    }

    function isStreamBody(value) {
      return typeof ReadableStream !== 'undefined' && value instanceof ReadableStream;
    }

    // Nothing below ever hands the native fetch a target URL. A request we
    // cannot route is rejected; it is never sent around the proxy.
    window.fetch = function (input, init) {
      var request = null;
      var source = input;
      try {
        if (typeof Request !== 'undefined' && input instanceof Request) {
          request = input;
          source = request.url;
        }
      } catch (error) {
        return refuse('this request cannot be read');
      }

      var url = routed(source);
      if (!url) return refuse('this request cannot be routed through the proxy');

      var stream = null;
      try {
        if (init && isStreamBody(init.body)) stream = init.body;
        else if (request && request.duplex === 'half' && request.body) stream = request.body;
      } catch (error) {
        stream = null;
      }

      if (!stream) {
        if (!request) return realFetch(url, init);
        try {
          return realFetch(url === request.url ? request : new Request(url, request));
        } catch (error) {
          return refuse('this request cannot be replayed through the proxy');
        }
      }

      // A body that is a ReadableStream carries the Fetch spec's
      // use-CORS-preflight flag, and Chrome only sends such a request over
      // HTTP/2: against an HTTP/1.1 origin it fails inside the browser with
      // ERR_ALPN_NEGOTIATION_FAILED and nothing reaches the network. Reading
      // the stream into a buffer drops the flag, so the upload goes out.
      return new Response(stream).arrayBuffer().then(
        function (buffer) {
          if (buffer.byteLength > streamBodyLimit) {
            throw new TypeError(
              'xsafe: this upload is larger than ' + streamBodyLimit + ' bytes and cannot be sent through the proxy',
            );
          }
          var options = { body: buffer };
          try {
            if (request) {
              options.method = request.method;
              options.headers = request.headers;
              options.credentials = request.credentials;
              options.cache = request.cache;
              options.redirect = request.redirect;
              options.referrerPolicy = request.referrerPolicy;
              options.integrity = request.integrity;
              options.keepalive = request.keepalive;
              options.signal = request.signal;
              if (request.mode !== 'navigate') options.mode = request.mode;
              if (request.referrer && request.referrer !== 'about:client') options.referrer = request.referrer;
            } else if (init) {
              for (var key in init) {
                if (Object.prototype.hasOwnProperty.call(init, key) && key !== 'body' && key !== 'duplex') {
                  options[key] = init[key];
                }
              }
            }
          } catch (error) {
            throw new TypeError('xsafe: this upload cannot be replayed through the proxy');
          }
          return realFetch(url, options);
        },
        function () {
          throw new TypeError('xsafe: this upload body could not be read');
        },
      );
    };
  }

  if (window.XMLHttpRequest) {
    var realOpen = XMLHttpRequest.prototype.open;
    XMLHttpRequest.prototype.open = function (method, url) {
      var args = Array.prototype.slice.call(arguments);
      var target = routed(url);
      if (!target) throw new TypeError('xsafe: this request cannot be routed through the proxy');
      args[1] = target;
      return realOpen.apply(this, args);
    };
  }

  if (window.WebSocket) {
    var RealWebSocket = window.WebSocket;
    var ProxiedWebSocket = function (url, protocols) {
      var target = routed(url);
      if (!target || !isProxySpace(target)) {
        throw new TypeError('xsafe: this socket cannot be routed through the proxy');
      }
      target = target.replace(/^http/, 'ws');
      if (protocols === undefined) return new RealWebSocket(target);
      return new RealWebSocket(target, protocols);
    };
    ProxiedWebSocket.prototype = RealWebSocket.prototype;
    ['CONNECTING', 'OPEN', 'CLOSING', 'CLOSED'].forEach(function (key) {
      ProxiedWebSocket[key] = RealWebSocket[key];
    });
    window.WebSocket = ProxiedWebSocket;
  }

  if (window.EventSource) {
    var RealEventSource = window.EventSource;
    window.EventSource = function (url, options) {
      var target = routed(url);
      if (!target || !isProxySpace(target)) {
        throw new TypeError('xsafe: this event stream cannot be routed through the proxy');
      }
      return new RealEventSource(target, options);
    };
    window.EventSource.prototype = RealEventSource.prototype;
  }

  ['Worker', 'SharedWorker'].forEach(function (name) {
    var Real = window[name];
    if (!Real) return;
    window[name] = function (url, options) {
      var target = routed(url);
      if (!target || !isProxySpace(target)) {
        throw new TypeError('xsafe: this worker cannot be routed through the proxy');
      }
      return new Real(target, options);
    };
    window[name].prototype = Real.prototype;
  });

  if (navigator.sendBeacon) {
    var realBeacon = navigator.sendBeacon.bind(navigator);
    navigator.sendBeacon = function (url, data) {
      var target = routed(url);
      if (!target || !isProxySpace(target)) return false;
      return realBeacon(target, data);
    };
  }

  if (window.open) {
    var realOpenWindow = window.open;
    window.open = function (url) {
      var args = Array.prototype.slice.call(arguments);
      if (url) {
        var target = routed(url);
        // A window we cannot route would load the site straight from the
        // browser; opening nothing is the safe answer.
        if (!target || !isProxySpace(target)) return null;
        args[0] = target;
      }
      return realOpenWindow.apply(window, args);
    };
  }

  // A history entry has to be a URL the engine can serve again: a reload or a
  // copied link lands on whatever the address bar holds. A page that writes a
  // pretty path of its own (`/watch?v=…`) onto our origin leaves a URL that
  // means nothing to the engine, so every write is coerced into the proxied
  // space, and a write that cannot be is dropped (the real URL stays).
  function historyUrl(value) {
    var proxied = toProxy(value);
    if (typeof proxied !== 'string' || !proxied) return '';
    if (proxied.indexOf(selfOrigin + route) === 0) return proxied;
    try {
      var url = new URL(proxied, selfOrigin);
      if (url.origin === selfOrigin) {
        // A path on our own origin that is not ours: it belongs to the site.
        if (url.pathname.indexOf(route) === 0) return url.href;
        return proxyFor(new URL(url.pathname + url.search + url.hash, targetUrl()).href);
      }
      return proxyFor(url.href);
    } catch (error) {
      return '';
    }
  }

  // Both the instance and the prototype: compiled page code sometimes calls
  // History.prototype.replaceState.call(history, …), which walks past a wrapper
  // that only shadows the instance method. A write that gets past this puts a
  // pretty path of the site's on our origin, and reload and copy-link break.
  ['pushState', 'replaceState'].forEach(function (name) {
    var real = (typeof History !== 'undefined' && History.prototype[name]) || history[name];
    if (!real) return;
    var wrapped = function (state, title, url) {
      var args = Array.prototype.slice.call(arguments);
      if (url) {
        var proxied = historyUrl(url);
        // A URL we cannot serve is worse than no URL: keep the real one.
        if (proxied) args[2] = proxied;
        else args.length = 2;
      }
      return real.apply(history, args);
    };
    try {
      if (typeof History !== 'undefined') History.prototype[name] = wrapped;
    } catch (error) {
      /* frozen prototype: the instance wrapper below still covers the usual call */
    }
    try {
      history[name] = wrapped;
    } catch (error) {
      /* ignore */
    }
  });

  // A frame with its own History object can move this document's URL with a
  // native call that never touches a wrapper in this realm:
  // History.prototype.replaceState.call(top.history, null, '', '/watch?v=…')
  // from an about:blank frame lands the bar on a site path of ours. Nothing in
  // this document can prevent that write, so the address is repaired after the
  // fact, and the drifted path is treated as a path of the site: the page's own
  // navigation survives and reload and copy-link work again.
  function repairAddress() {
    try {
      if (location.href.indexOf(selfOrigin + route) === 0) return;
      var drifted = location.pathname + location.search + location.hash;
      var proxied = proxyFor(new URL(drifted, targetUrl()).href);
      if (!proxied || proxied.indexOf(selfOrigin + route) !== 0) return;
      history.replaceState(history.state, document.title, proxied);
    } catch (error) {
      /* the page still renders; only the address bar is off */
    }
  }

  try {
    setInterval(repairAddress, 250);
    window.addEventListener('popstate', repairAddress);
    window.addEventListener('hashchange', repairAddress);
  } catch (error) {
    /* ignore */
  }

  // If the address bar was moved onto a path of ours before this shim ran, put
  // the real proxied URL back so reload and copy-link work.
  (function restoreAddress() {
    try {
      if (!cfg.page) return;
      if (location.href.indexOf(selfOrigin + route) === 0) return;
      var real = proxyFor(cfg.page);
      if (real && real.indexOf(selfOrigin + route) === 0) history.replaceState(history.state, document.title, real);
    } catch (error) {
      /* the page still renders; only the address bar is off */
    }
  })();

  // ---- element URL properties -------------------------------------------

  function hookProperty(proto, name) {
    if (!proto) return;
    var descriptor = Object.getOwnPropertyDescriptor(proto, name);
    if (!descriptor || !descriptor.set || !descriptor.get) return;
    try {
      Object.defineProperty(proto, name, {
        configurable: true,
        enumerable: descriptor.enumerable,
        get: descriptor.get,
        set: function (value) {
          var text = '';
          try {
            // The native setter coerces with String(), so an object with a
            // toString() is a URL in disguise: route what it actually yields.
            text = value === null || value === undefined ? '' : String(value);
          } catch (error) {
            return undefined;
          }
          if (!text) return descriptor.set.call(this, value);
          var proxied = null;
          try {
            proxied = routed(text);
          } catch (error) {
            proxied = null;
          }
          // A write we cannot route is dropped: the property keeps the value it
          // had, rather than pointing the browser at the site.
          if (!proxied) return undefined;
          return descriptor.set.call(this, proxied);
        },
      });
    } catch (error) {
      /* a locked-down prototype: the server-side rewriting still applies */
    }
  }

  [
    [window.HTMLImageElement, 'src'],
    [window.HTMLScriptElement, 'src'],
    [window.HTMLIFrameElement, 'src'],
    [window.HTMLMediaElement, 'src'],
    [window.HTMLSourceElement, 'src'],
    [window.HTMLEmbedElement, 'src'],
    [window.HTMLTrackElement, 'src'],
    [window.HTMLAnchorElement, 'href'],
    [window.HTMLLinkElement, 'href'],
    [window.HTMLObjectElement, 'data'],
    [window.HTMLFormElement, 'action'],
  ].forEach(function (pair) {
    hookProperty(pair[0] && pair[0].prototype, pair[1]);
  });

  // An href can be created by innerHTML, by setAttribute, or by a template that
  // never goes through the property setters above. The click is the last place
  // where every one of those paths is visible, so the guard lives there.
  window.addEventListener(
    'click',
    function (event) {
      var node = event.target;
      while (node && node.nodeType === 1 && node.tagName !== 'A') node = node.parentNode;
      if (!node || node.tagName !== 'A') return;
      var href = node.getAttribute('href');
      if (!href || /^(?:javascript|mailto|tel|sms|data|blob|about):/i.test(href)) return;
      var proxied = null;
      try {
        // A path-only URL of ours resolves against the site if it is handed to
        // new URL with the page as the base, so settle it against our origin.
        var text = String(href);
        var absolute = text.indexOf(route) === 0 ? selfOrigin + text : text;
        proxied = routed(new URL(absolute, targetUrl()).href);
      } catch (error) {
        proxied = null;
      }
      // A target we cannot compose would be followed natively, out of the
      // proxy; stop the click instead.
      if (!proxied) {
        event.preventDefault();
        return;
      }
      if (proxied === node.href) return;
      if (proxied.indexOf(selfOrigin + route) !== 0) {
        event.preventDefault();
        return;
      }
      event.preventDefault();
      if (node.target === '_blank') {
        window.open(proxied);
      } else {
        location.assign(proxied);
      }
    },
    true,
  );

  window.addEventListener(
    'submit',
    function (event) {
      var form = event.target;
      if (!form || !form.action) return;
      var proxied = null;
      try {
        proxied = routed(String(form.action));
      } catch (error) {
        proxied = null;
      }
      if (!proxied) {
        // A submission we cannot route would post straight to the site.
        event.preventDefault();
        return;
      }
      if (isLocalScheme(proxied)) return;
      if (!isProxySpace(proxied)) {
        event.preventDefault();
        return;
      }
      if (proxied !== form.action) form.action = proxied;
    },
    true,
  );

  // A meta refresh inserted after load navigates the top frame without going
  // through any API a shim can wrap, so watch the tree for one: route its URL,
  // and drop the tag when the URL is one we cannot serve.
  function guardMeta(node) {
    if (!node || node.nodeType !== 1) return;
    var metas;
    if (node.tagName === 'META') metas = [node];
    else if (node.querySelectorAll) metas = node.querySelectorAll('meta[http-equiv]');
    else return;
    for (var i = 0; i < metas.length; i += 1) {
      var meta = metas[i];
      if (String(meta.getAttribute('http-equiv') || '').toLowerCase() !== 'refresh') continue;
      var content = String(meta.getAttribute('content') || '');
      var match = /^\s*([0-9.]*)\s*[;,]?\s*url\s*=\s*(.+)$/i.exec(content);
      if (!match) continue;
      var raw = match[2].replace(/^['"]|['"]$/g, '').trim();
      var target = routed(raw);
      if (!target) {
        if (meta.parentNode) meta.parentNode.removeChild(meta);
        continue;
      }
      meta.setAttribute('content', (match[1] || '0') + ';url=' + target);
    }
  }

  function watchMeta() {
    if (!document.documentElement) return;
    guardMeta(document.documentElement);
    if (typeof MutationObserver === 'undefined') return;
    new MutationObserver(function (records) {
      for (var i = 0; i < records.length; i += 1) {
        var added = records[i].addedNodes;
        for (var j = 0; j < added.length; j += 1) guardMeta(added[j]);
      }
    }).observe(document.documentElement, { childList: true, subtree: true });
  }

  watchMeta();

  // A page can set integrity on a script or a link after the document is
  // parsed, and a digest over the site's bytes never matches what we serve.
  // Dropping it is the only correct answer: the resource is ours now. This is
  // done at the point of writing rather than by watching the DOM: an observer
  // over a page that mutates constantly turns into its own work, and a page that
  // re-adds the attribute turns into a loop.
  var STRIPPED_ATTRIBUTES = ['integrity', 'crossorigin'];

  try {
    var realSetAttribute = Element.prototype.setAttribute;
    Element.prototype.setAttribute = function (name, value) {
      if (typeof name === 'string' && STRIPPED_ATTRIBUTES.indexOf(name.toLowerCase()) !== -1) return undefined;
      return realSetAttribute.call(this, name, value);
    };
  } catch (error) {
    /* nothing to do: the server-side strip still applies */
  }

  [[window.HTMLScriptElement, 'integrity'], [window.HTMLLinkElement, 'integrity']].forEach(function (pair) {
    var proto = pair[0] && pair[0].prototype;
    if (!proto) return;
    try {
      Object.defineProperty(proto, pair[1], {
        configurable: true,
        get: function () {
          return '';
        },
        set: function () {
          /* a digest over the site's bytes cannot match what we serve */
        },
      });
    } catch (error) {
      /* leave it alone */
    }
  });

  // ---- origin identity ---------------------------------------------------

  if (!skip('domain')) try {
    Object.defineProperty(Document.prototype, 'domain', {
      configurable: true,
      get: function () {
        return new URL(targetUrl()).hostname;
      },
      set: function () {
        /* a page cannot widen its own domain through us */
      },
    });
  } catch (error) {
    /* older engines: server-side rewriting of document.domain still applies */
  }

  // Some code resolves its own URLs against document.baseURI, which would
  // otherwise be our path.
  if (!skip('baseURI')) try {
    Object.defineProperty(Document.prototype, 'baseURI', {
      configurable: true,
      get: function () {
        return targetUrl();
      },
    });
  } catch (error) {
    /* not configurable: the server-side rewriting still applies */
  }

  // ---- document.cookie ---------------------------------------------------

  var cookieCache = Array.isArray(cfg.cookies) ? cfg.cookies : [];
  var cookiePending = null;



  function loadCookies() {
    if (cookieCache && cookieCache.length) return Promise.resolve(cookieCache);
    if (cookiePending) return cookiePending;
    cookiePending = fetch(selfOrigin + base + '/_cookies?url=' + encodeURIComponent(targetUrl()), {
      credentials: 'omit',
      cache: 'no-store',
    })
      .then(function (response) {
        return response.ok ? response.json() : { cookies: [] };
      })
      .then(function (body) {
        cookieCache = body.cookies || [];
        cookiePending = null;
        return cookieCache;
      })
      .catch(function () {
        cookiePending = null;
        return [];
      });
    return cookiePending;
  }

  // A sandboxed iframe has an opaque origin and its own document.cookie throws.
  // Faking a value there changes what the frame's code does.
  function cookieBlocked() {
    try {
      return self.origin === 'null';
    } catch (error) {
      return true;
    }
  }

  var cookieTraced = 0;

  function cookieString() {
    if (cfg.trace === 'cookie' && cookieTraced < 3) {
      cookieTraced += 1;
      try {
        console.log('XSAFE_COOKIE_READ ' + new Error().stack);
      } catch (error) {}
    }
    if (cookieBlocked()) throw new DOMException('The document is sandboxed and lacks the allow-same-origin flag.', 'SecurityError');
    if (!cookieCache || !cookieCache.length) loadCookies();
    // A browser never shows an HttpOnly cookie to script, so neither do we.
    return cookieCache
      .filter(function (cookie) {
        return cookie && !cookie.httpOnly;
      })
      .map(function (cookie) {
        return cookie.name + '=' + cookie.value;
      })
      .join('; ');
  }

  function setCookie(value) {
    if (cookieBlocked()) throw new DOMException('The document is sandboxed and lacks the allow-same-origin flag.', 'SecurityError');
    if (typeof value !== 'string') return;
    var parts = value.split(';');
    var pair = parts.shift() || '';
    var eq = pair.indexOf('=');
    if (eq <= 0) return;
    var cookie = {
      name: pair.slice(0, eq).trim(),
      value: pair.slice(eq + 1).trim(),
      domain: new URL(targetUrl()).hostname,
      path: '/',
    };
    parts.forEach(function (attribute) {
      var bits = attribute.split('=');
      var key = (bits[0] || '').trim().toLowerCase();
      var val = (bits.slice(1).join('=') || '').trim();
      if (key === 'path') cookie.path = val || '/';
      else if (key === 'domain') cookie.domain = val.replace(/^\./, '') || cookie.domain;
      else if (key === 'expires') cookie.expires = val;
      else if (key === 'secure') cookie.secure = true;
      else if (key === 'httponly') cookie.httpOnly = true;
      else if (key === 'samesite') cookie.sameSite = val;
    });
    if (cookieCache) {
      cookieCache = cookieCache
        .filter(function (existing) {
          return !(existing.name === cookie.name && existing.path === cookie.path);
        })
        .concat([cookie]);
    }
    fetch(selfOrigin + base + '/_cookies', {
      method: 'POST',
      credentials: 'omit',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url: targetUrl(), cookies: [cookie] }),
    }).catch(function () {});
  }

  // Only take over document.cookie when there is something to show. A page
  // whose jar is empty reads '' either way, and replacing the native accessor
  // for nothing changes what some frameworks see during hydration.
  var hasVisibleCookies = cookieCache.some(function (cookie) {
    return cookie && !cookie.httpOnly;
  });
  if (cfg.cookieMode === 'always') hasVisibleCookies = true;
  if (cfg.cookieMode === 'empty') cookieCache = [];

  if (!skip('cookie') && hasVisibleCookies) {
    try {
      Object.defineProperty(Document.prototype, 'cookie', {
        configurable: true,
        enumerable: true,
        get: cookieString,
        set: setCookie,
      });
    } catch (error) {
      Object.defineProperty(xsafe, 'cookie', { configurable: true, get: cookieString, set: setCookie });
    }
  }
  loadCookies();

  // ---- location ----------------------------------------------------------

  function navigateTo(value, replace) {
    var target = routed(value);
    // A write we cannot serve would take the tab to the site itself; leaving
    // the page where it is beats leaving the proxy.
    if (!target) return;
    if (replace) location.replace(target);
    else location.href = target;
  }

  function locationProxy() {
    var target = new URL(targetUrl());
    return {
      get href() {
        // The document's real URL, not the site's. A page that compares
        // location.href with top.location.href or document.URL must get the same
        // answer from all three, or it decides it is embedded somewhere it should
        // not be and navigates the top frame to its canonical URL. Writes still
        // go through the setter below.
        return location.href;
      },
      set href(value) {
        navigateTo(value, false);
      },
      get pathname() {
        return target.pathname;
      },
      set pathname(value) {
        navigateTo(new URL(value, targetUrl()).href, false);
      },
      get search() {
        return target.search;
      },
      set search(value) {
        navigateTo(new URL(target.pathname + value, targetUrl()).href, false);
      },
      get hash() {
        return location.hash;
      },
      set hash(value) {
        location.hash = value;
      },
      assign: function (value) {
        navigateTo(value, false);
      },
      replace: function (value) {
        navigateTo(value, true);
      },
      reload: function () {
        location.reload();
      },
      toString: function () {
        return location.href;
      },
    };
  }

  if (!skip('loc')) xsafe.loc = locationProxy();
})();
