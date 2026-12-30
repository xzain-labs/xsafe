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
  var selfOrigin = location.origin;

  function targetUrl() {
    return pageUrl;
  }

  function proxyFor(absolute) {
    var url = new URL(absolute);
    var scheme = url.protocol.slice(0, -1);
    return selfOrigin + route + scheme + '/' + url.host + url.pathname + url.search;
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
    if (url.origin === selfOrigin && url.pathname.indexOf(route) === 0) return url.href;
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

  var xsafe = {
    base: base,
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
    window.fetch = function (input, init) {
      try {
        if (typeof Request !== 'undefined' && input instanceof Request) {
          var rewritten = toProxy(input.url);
          if (rewritten !== input.url) input = new Request(rewritten, input);
        } else {
          input = toProxy(input);
        }
      } catch (error) {
        /* fall through with the original */
      }
      return realFetch(input, init);
    };
  }

  if (window.XMLHttpRequest) {
    var realOpen = XMLHttpRequest.prototype.open;
    XMLHttpRequest.prototype.open = function (method, url) {
      var args = Array.prototype.slice.call(arguments);
      try {
        args[1] = toProxy(url);
      } catch (error) {
        /* original */
      }
      return realOpen.apply(this, args);
    };
  }

  if (window.WebSocket) {
    var RealWebSocket = window.WebSocket;
    var ProxiedWebSocket = function (url, protocols) {
      var target = wsUrl(url);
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
      return new RealEventSource(toProxy(url), options);
    };
    window.EventSource.prototype = RealEventSource.prototype;
  }

  ['Worker', 'SharedWorker'].forEach(function (name) {
    var Real = window[name];
    if (!Real) return;
    window[name] = function (url, options) {
      return new Real(toProxy(url), options);
    };
    window[name].prototype = Real.prototype;
  });

  if (navigator.sendBeacon) {
    var realBeacon = navigator.sendBeacon.bind(navigator);
    navigator.sendBeacon = function (url, data) {
      return realBeacon(toProxy(url), data);
    };
  }

  if (window.open) {
    var realOpenWindow = window.open;
    window.open = function (url) {
      var args = Array.prototype.slice.call(arguments);
      if (url) args[0] = toProxy(url);
      return realOpenWindow.apply(window, args);
    };
  }

  ['pushState', 'replaceState'].forEach(function (name) {
    var real = history[name];
    if (!real) return;
    history[name] = function (state, title, url) {
      var args = Array.prototype.slice.call(arguments);
      if (url) {
        var proxied = toProxy(url);
        // The history API refuses a cross-origin URL, and ours is same-origin.
        args[2] = proxied;
      }
      return real.apply(history, args);
    };
  });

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
          try {
            if (typeof value === 'string' && value) value = toProxy(value);
          } catch (error) {
            /* original */
          }
          return descriptor.set.call(this, value);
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

  document.addEventListener(
    'submit',
    function (event) {
      var form = event.target;
      if (!form || !form.action) return;
      try {
        var proxied = toProxy(form.action);
        if (proxied !== form.action) form.action = proxied;
      } catch (error) {
        /* the rewritten attribute is still correct */
      }
    },
    true,
  );

  // ---- origin identity ---------------------------------------------------

  try {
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

  // ---- document.cookie ---------------------------------------------------

  var cookieCache = null;
  var cookiePending = null;

  function loadCookies() {
    if (cookieCache) return Promise.resolve(cookieCache);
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

  function cookieString() {
    if (!cookieCache) {
      loadCookies();
      return '';
    }
    return cookieCache
      .map(function (cookie) {
        return cookie.name + '=' + cookie.value;
      })
      .join('; ');
  }

  function setCookie(value) {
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

  Object.defineProperty(xsafe, 'cookie', {
    configurable: true,
    get: cookieString,
    set: setCookie,
  });
  loadCookies();

  // ---- location ----------------------------------------------------------

  function locationProxy() {
    var target = new URL(targetUrl());
    return {
      get href() {
        return targetUrl();
      },
      set href(value) {
        location.href = toProxy(value);
      },
      get pathname() {
        return target.pathname;
      },
      set pathname(value) {
        location.href = toProxy(new URL(value, targetUrl()).href);
      },
      get search() {
        return target.search;
      },
      set search(value) {
        location.href = toProxy(new URL(target.pathname + value, targetUrl()).href);
      },
      get hash() {
        return location.hash;
      },
      set hash(value) {
        location.hash = value;
      },
      assign: function (value) {
        location.assign(toProxy(value));
      },
      replace: function (value) {
        location.replace(toProxy(value));
      },
      reload: function () {
        location.reload();
      },
      toString: function () {
        return targetUrl();
      },
    };
  }

  xsafe.loc = locationProxy();
})();
