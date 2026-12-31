/*
 * The one place that composes a proxied URL.
 *
 * Every caller — the in-page shim, the session launcher, anything else that has
 * to turn a target URL into a path on our origin — uses this, so there is a
 * single answer to what a proxied URL looks like:
 *
 *   /<config>/<session>/rw/<scheme>/<host><path><search>
 *
 * A second composer that emitted the old /<config>/<session>/<target> shape put
 * a real deployment's address bar on a URL that was not a proxied URL at all.
 */
(function () {
  function rwPath(base, session, target) {
    var url;
    try {
      url = target instanceof URL ? target : new URL(String(target));
    } catch (error) {
      return '';
    }
    var scheme = url.protocol.slice(0, -1);
    if (scheme !== 'http' && scheme !== 'https' && scheme !== 'ws' && scheme !== 'wss') return '';
    return base + '/' + session + '/rw/' + scheme + '/' + url.host + url.pathname + url.search;
  }

  var api = { rwPath: rwPath };
  if (typeof window !== 'undefined') window.__xsafeCompose = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();
