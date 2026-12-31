import { load } from 'cheerio';

import { rewriteCss } from './css.js';
import { rewriteJs } from './js.js';
import { encodeWithBase, rewriteRef } from './url.js';

/**
 * HTML rewriting.
 *
 * Every URL the markup carries is mapped onto our path space: attributes,
 * `srcset` lists, `style` attributes, inline stylesheets, inline scripts and
 * `meta refresh`. Then the shim is injected as the first thing in `<head>`, so
 * it runs before any page script.
 *
 * Attributes that would stop our own resources from loading are removed:
 * `integrity` (we may change the bytes of a script) and `crossorigin` (every
 * resource is same-origin now). The page's CSP meta tag is dropped here and the
 * header is dropped in proxy.js.
 */

const URL_ATTRIBUTES = [
  'href',
  'src',
  'action',
  'formaction',
  'poster',
  'data',
  'cite',
  'background',
  'longdesc',
  'manifest',
  'xlink:href',
  'from',
  'to',
  'values',
];

const DROP_ATTRIBUTES = ['integrity', 'crossorigin', 'crossorigin', 'fetchpriority'];

const NON_JS_SCRIPT_TYPES = /^(?:application\/(?:ld\+)?json|application\/xml|text\/(?:template|html|plain|x-handlebars-template)|importmap)$/i;

function rewriteSrcset(value, pageUrl, base) {
  return String(value)
    .split(',')
    .map((part) => {
      const trimmed = part.trim();
      if (!trimmed) return '';
      const space = trimmed.search(/\s/);
      const url = space === -1 ? trimmed : trimmed.slice(0, space);
      const descriptor = space === -1 ? '' : trimmed.slice(space);
      if (/^data:/i.test(url)) return trimmed;
      const rewritten = rewriteRef(pageUrl, url, base);
      return rewritten ? `${rewritten}${descriptor}` : trimmed;
    })
    .filter(Boolean)
    .join(', ');
}

function rewritePing(value, pageUrl, base) {
  return String(value)
    .split(/\s+/)
    .map((url) => rewriteRef(pageUrl, url, base) || url)
    .join(' ');
}

function rewriteRefresh(content, pageUrl, base) {
  const match = /^(\s*[\d.]+\s*;\s*url\s*=\s*)(['"]?)([^'"]+)\2(.*)$/i.exec(String(content));
  if (!match) return null;
  const rewritten = rewriteRef(pageUrl, match[3], base);
  if (!rewritten) return null;
  return `${match[1]}${match[2]}${rewritten}${match[2]}${match[4]}`;
}

export function shimTag({ base, pageUrl, origin, cookies = '' }) {
  const config = {
    base,
    page: pageUrl,
    origin,
    route: 'rw',
    skip: process.env.XSAFE_SHIM_SKIP || '',
    trace: process.env.XSAFE_SHIM_TRACE || '',
    cookieMode: process.env.XSAFE_SHIM_COOKIE_MODE || '',
    // The jar's contents at serve time: document.cookie has to answer
    // synchronously, or a page that renders from a cookie sees an empty one and
    // its hydration mismatches.
    cookies: cookies || [],
  };
  return (
    `<script src="${base}/rw/_xsafe/compose.js"></script>` +
    `<script>window.__xsafe=${JSON.stringify(config).replace(/</g, '\\u003c')};</script>` +
    `<script src="${base}/rw/_xsafe/shim.js"></script>` +
    // The toolbar the launcher shows above an iframe has no shell to live in
    // here, so it is injected into the page and draws itself in a shadow root.
    `<script src="${base}/rw/_xsafe/toolbar.js" defer></script>`
  );
}

/**
 * Rewrite a whole HTML document.
 *
 * `base` is the session prefix (`/<config>/<session>`), `pageUrl` the absolute
 * URL the document came from.
 */
/** Inject the shim only, leaving the document's markup byte for byte as it came. */
export function injectShimOnly(html, { base, pageUrl, cookies = '' }) {
  if (typeof html !== 'string' || !html) return html;
  const tag = shimTag({ base, pageUrl, cookies, origin: (() => {
    try {
      const url = new URL(pageUrl);
      return `${url.protocol}//${url.host}`;
    } catch {
      return '';
    }
  })() });
  const head = /<head[^>]*>/i.exec(html);
  if (head) {
    const at = head.index + head[0].length;
    return html.slice(0, at) + tag + html.slice(at);
  }
  const htmlTag = /<html[^>]*>/i.exec(html);
  if (htmlTag) {
    const at = htmlTag.index + htmlTag[0].length;
    return `${html.slice(0, at)}<head>${tag}</head>${html.slice(at)}`;
  }
  return tag + html;
}

export function rewriteHtml(html, { base, pageUrl, depth = 0, cookies = '', selfOrigin = '' }) {
  if (typeof html !== 'string' || !html) return html;
  const $ = load(html, { scriptingEnabled: true });

  // A <base href> moves every relative reference on the page; resolve it first
  // so the rest of the rewriting uses the same base the browser will.
  let effectiveBase = pageUrl;
  const baseTag = $('base[href]').first();
  if (baseTag.length) {
    try {
      effectiveBase = new URL(baseTag.attr('href'), pageUrl).href;
    } catch {
      effectiveBase = pageUrl;
    }
    baseTag.attr('href', rewriteRef(pageUrl, baseTag.attr('href'), base) || effectiveBase);
  }

  // CSP delivered in a meta tag would block our own rewriting; the header form
  // is handled in proxy.js.
  $('meta[http-equiv]').each((_, element) => {
    const node = $(element);
    const equiv = String(node.attr('http-equiv') || '').toLowerCase();
    if (equiv === 'content-security-policy' || equiv === 'content-security-policy-report-only') {
      node.remove();
      return;
    }
    if (equiv === 'refresh') {
      const rewritten = rewriteRefresh(node.attr('content') || '', effectiveBase, base);
      if (rewritten) node.attr('content', rewritten);
    }
  });

  $('*').each((_, element) => {
    const node = $(element);
    if (element.type !== 'tag' && element.type !== 'script' && element.type !== 'style') return;

    for (const name of DROP_ATTRIBUTES) {
      if (node.attr(name) !== undefined) node.removeAttr(name);
    }

    for (const name of URL_ATTRIBUTES) {
      const value = node.attr(name);
      if (value === undefined) continue;
      const rewritten = rewriteRef(effectiveBase, value, base);
      if (rewritten) node.attr(name, rewritten);
    }

    for (const name of ['srcset', 'imagesrcset']) {
      const value = node.attr(name);
      if (value === undefined) continue;
      node.attr(name, rewriteSrcset(value, effectiveBase, base));
    }

    const ping = node.attr('ping');
    if (ping !== undefined) node.attr('ping', rewritePing(ping, effectiveBase, base));

    const style = node.attr('style');
    if (style) node.attr('style', rewriteCss(style, { baseUrl: effectiveBase, base }));

    if (node.attr('srcdoc') !== undefined && depth < 2) {
      const inner = node.attr('srcdoc') || '';
      node.attr('srcdoc', rewriteHtml(inner, { base, pageUrl: effectiveBase, depth: depth + 1, cookies, selfOrigin }));
    }

    const tag = (element.name || '').toLowerCase();
    if (tag === 'style') {
      const css = node.html();
      if (css) node.text(rewriteCss(css, { baseUrl: effectiveBase, base }));
    }
    if (tag === 'script') {
      const type = String(node.attr('type') || '').trim();
      if (type && NON_JS_SCRIPT_TYPES.test(type)) return;
      if (node.attr('src')) return; // external: rewritten as a URL above, body handled when fetched
      const code = node.html();
      if (code && code.trim()) node.text(rewriteJs(code, { base, pageUrl: effectiveBase, selfOrigin }));
    }
  });

  // The shim goes first in <head> so it is installed before any page script.
  const tag = shimTag({ base, pageUrl: effectiveBase, cookies, origin: (() => {
    try {
      const url = new URL(effectiveBase);
      return `${url.protocol}//${url.host}`;
    } catch {
      return '';
    }
  })() });
  const head = $('head').first();
  if (head.length) head.prepend(tag);
  else $('html').prepend(`<head>${tag}</head>`);

  return $.html();
}

export { encodeWithBase };
