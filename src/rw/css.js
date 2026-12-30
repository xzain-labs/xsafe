import { rewriteRef } from './url.js';

/**
 * CSS rewriting.
 *
 * The interesting references in CSS are `url(...)` and `@import`. Relative
 * ones keep working because a stylesheet is served at its own proxied path, so
 * only root-relative, protocol-relative and absolute references are rewritten.
 * Comments and strings are skipped so a `url(` inside either cannot corrupt the
 * output.
 */

function readString(css, start) {
  const quote = css[start];
  let i = start + 1;
  while (i < css.length) {
    const ch = css[i];
    if (ch === '\\') {
      i += 2;
      continue;
    }
    if (ch === quote) return i + 1;
    if (ch === '\n') return i;
    i += 1;
  }
  return css.length;
}

function readUrl(css, start) {
  // start points at the `(` of `url(`.
  let i = start + 1;
  let depth = 1;
  while (i < css.length) {
    const ch = css[i];
    if (ch === '\\') {
      i += 2;
      continue;
    }
    if (ch === '"' || ch === "'") {
      i = readString(css, i);
      continue;
    }
    if (ch === '(') depth += 1;
    if (ch === ')') {
      depth -= 1;
      if (depth === 0) return i;
    }
    i += 1;
  }
  return -1;
}

function unquote(value) {
  const trimmed = value.trim();
  if (trimmed.length >= 2 && (trimmed[0] === '"' || trimmed[0] === "'") && trimmed[trimmed.length - 1] === trimmed[0]) {
    return { value: trimmed.slice(1, -1), quoted: true, quote: trimmed[0] };
  }
  return { value: trimmed, quoted: false, quote: '' };
}

export function rewriteCss(css, { baseUrl, base = '', isRewritten = () => false }) {
  if (typeof css !== 'string' || !css) return css;
  let out = '';
  let i = 0;
  while (i < css.length) {
    const ch = css[i];

    if (ch === '/' && css[i + 1] === '*') {
      const end = css.indexOf('*/', i + 2);
      const stop = end === -1 ? css.length : end + 2;
      out += css.slice(i, stop);
      i = stop;
      continue;
    }

    if (ch === '"' || ch === "'") {
      const end = readString(css, i);
      out += css.slice(i, end);
      i = end;
      continue;
    }

    // url( ... )
    if ((ch === 'u' || ch === 'U') && /^url\(/i.test(css.slice(i, i + 4)) && !/[\w-]/.test(css[i - 1] || '')) {
      const open = i + 3;
      const close = readUrl(css, open);
      if (close !== -1) {
        const inner = css.slice(open + 1, close);
        const { value, quoted, quote } = unquote(inner);
        const rewritten = isRewritten(value) ? null : rewriteRef(baseUrl, value, base);
        if (rewritten) {
          out += `url(${quoted ? quote + rewritten + quote : rewritten})`;
        } else {
          out += css.slice(i, close + 1);
        }
        i = close + 1;
        continue;
      }
    }

    // @import "..." / @import url(...) — the url() form is handled above.
    if (ch === '@' && /^@import\b/i.test(css.slice(i, i + 8))) {
      let j = i + 7;
      while (j < css.length && /\s/.test(css[j])) j += 1;
      out += css.slice(i, j);
      if (css[j] === '"' || css[j] === "'") {
        const end = readString(css, j);
        const raw = css.slice(j + 1, end - 1);
        const rewritten = isRewritten(raw) ? null : rewriteRef(baseUrl, raw, base);
        out += rewritten ? `${css[j]}${rewritten}${css[j]}` : css.slice(j, end);
        i = end;
        continue;
      }
      i = j;
      continue;
    }

    out += ch;
    i += 1;
  }
  return out;
}

/** Every URL the stylesheet points at, in document order. Used by tests. */
export function cssUrls(css) {
  const found = [];
  const pattern = /url\(\s*(['"]?)([^'")]+)\1\s*\)/gi;
  let match;
  while ((match = pattern.exec(css))) found.push(match[2]);
  return found;
}
