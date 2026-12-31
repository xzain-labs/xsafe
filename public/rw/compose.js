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
  // A target can arrive without its scheme: an input box, a decoded handoff, a
  // string a page built from `location.host + location.pathname`. Dropping the
  // scheme segment then would make `rw/www.youtube.com/watch` — a path the
  // engine cannot parse, because the host lands where the scheme belongs. A
  // scheme-less target is resolved against https instead.
  function absolute(target) {
    var value = String(target == null ? '' : target).trim();
    if (!value) return '';
    if (/^[a-z][a-z0-9+.-]*:/i.test(value)) return value;
    if (value.indexOf('//') === 0) return 'https:' + value;
    return 'https://' + value;
  }

  function rwPath(base, session, target) {
    var url;
    try {
      url = target instanceof URL ? target : new URL(absolute(target));
    } catch (error) {
      return '';
    }
    var scheme = url.protocol.slice(0, -1);
    if (scheme !== 'http' && scheme !== 'https' && scheme !== 'ws' && scheme !== 'wss') return '';
    if (!url.host) return '';
    // Never emit a path with an empty segment where the scheme belongs.
    return base + '/' + session + '/rw/' + scheme + '/' + url.host + url.pathname + url.search;
  }

  var api = { rwPath: rwPath };
  if (typeof window !== 'undefined') window.__xsafeCompose = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();
