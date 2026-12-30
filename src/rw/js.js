import { tokenizer } from 'acorn';

import { encodeUrl, rewriteRef } from './url.js';

/**
 * JavaScript rewriting.
 *
 * Two kinds of change, both at token level so strings, comments and regexes are
 * never touched by accident:
 *
 *   1. URL literals. `"https://cdn.example/x.js"` becomes our path for it, and
 *      so does `"//cdn.example/x.js"`. Root-relative and plain relative strings
 *      are left alone: the client shim resolves those at call time, where we
 *      can tell a URL from any other string.
 *   2. Origin identity. `document.domain`, `location.hostname`, `location.host`,
 *      `location.port`, `location.protocol` and `location.origin` become the
 *      site's own values, and `document.cookie` / `location.href` & friends go
 *      through the shim, which maps them onto the real document.
 *
 * acorn's tokenizer is used rather than a regex over the source: it knows the
 * difference between a division and a regular expression, and it reports where
 * every literal starts and ends. If the code does not tokenize (a dialect we do
 * not understand), the tokens found up to that point are still rewritten and the
 * rest of the file is passed through untouched.
 */

const MEMBER_OF_LOCATION = new Set(['href', 'pathname', 'search', 'hash', 'assign', 'replace']);

// Guarded so the same code still runs where the shim is absent (a worker, an
// eval'd string in another realm): fall back to the real object instead of
// throwing on an undefined global.
const LOC = '(self.__xsafe&&self.__xsafe.loc||location)';
const DOC = '(self.__xsafe||document)';
const STRING_OF_LOCATION = new Set(['hostname', 'host', 'port', 'protocol', 'origin']);

function quoteOf(raw) {
  const first = raw[0];
  return first === '"' || first === "'" ? first : '"';
}

function absoluteUrlInString(value) {
  if (typeof value !== 'string' || value.length < 8) return null;
  if (/^https?:\/\//i.test(value) || /^wss?:\/\//i.test(value)) return value;
  if (value.startsWith('//') && value.length > 2) return `https:${value}`;
  return null;
}

function tokensOf(code) {
  const tokens = [];
  try {
    const walk = tokenizer(code, { ecmaVersion: 'latest', allowHashBang: true, allowAwaitOutsideFunction: true });
    for (;;) {
      const token = walk.getToken();
      if (!token || token.type.label === 'eof') break;
      tokens.push(token);
    }
  } catch {
    // Keep whatever tokenized before the parser gave up.
  }
  return tokens;
}

/** Rewrite one JavaScript source text. */
export function rewriteJs(code, { base = '', pageUrl = '' } = {}) {
  if (typeof code !== 'string' || !code) return code;
  const host = (() => {
    try {
      return new URL(pageUrl).host;
    } catch {
      return '';
    }
  })();
  const hostname = (() => {
    try {
      return new URL(pageUrl).hostname;
    } catch {
      return '';
    }
  })();
  const origin = (() => {
    try {
      const url = new URL(pageUrl);
      return `${url.protocol}//${url.host}`;
    } catch {
      return '';
    }
  })();

  const tokens = tokensOf(code);
  const edits = [];
  const literal = (value) => JSON.stringify(value);

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];

    if (token.type.label === 'string') {
      const absolute = absoluteUrlInString(token.value);
      if (!absolute) continue;
      const encoded = base ? `${base}${encodeUrl(absolute) || ''}` : encodeUrl(absolute);
      if (!encoded) continue;
      const quote = quoteOf(code.slice(token.start, token.end));
      edits.push({ start: token.start, end: token.end, text: `${quote}${encoded}${quote}` });
      continue;
    }

    if (token.type.label === 'template') {
      // Only whole quasis: absolute URLs inside a template literal, no
      // attempt to rewrite the interpolated parts.
      const raw = code.slice(token.start, token.end);
      if (!/https?:\/\//i.test(raw)) continue;
      const replaced = raw.replace(/https?:\/\/[^\s'"`<>\\]+/gi, (match) => {
        const encoded = encodeUrl(match);
        return encoded ? (base ? `${base}${encoded}` : encoded) : match;
      });
      if (replaced !== raw) edits.push({ start: token.start, end: token.end, text: replaced });
      continue;
    }

    if (token.type.label !== 'name') continue;
    if (!['document', 'location', 'window', 'self', 'top'].includes(token.value)) continue;

    const previous = tokens[i - 1];
    if (previous && (previous.type.label === '.' || previous.type.label === '?.')) continue;

    const dot = tokens[i + 1];
    const member = tokens[i + 2];
    if (!dot || dot.type.label !== '.' || !member || member.type.label !== 'name') continue;

    const objectName = token.value;
    const memberName = member.value;

    if (objectName === 'document' && memberName === 'domain' && hostname) {
      edits.push({ start: token.start, end: member.end, text: literal(hostname) });
      continue;
    }
    // document.cookie is left alone here: the shim installs the property on
    // Document.prototype, which keeps native behaviour for everything that
    // inspects it rather than reading it.

    if ((objectName === 'window' || objectName === 'self') && memberName === 'origin' && origin) {
      edits.push({ start: token.start, end: member.end, text: literal(origin) });
      continue;
    }
    if (objectName !== 'document' && memberName === 'location') {
      // self.location / window.location / top.location / parent.location:
      // same members, same replacements, one token further along.
      const nextDot = tokens[i + 3];
      const nextMember = tokens[i + 4];
      if (nextDot && nextDot.type.label === '.' && nextMember && nextMember.type.label === 'name') {
        const name = nextMember.value;
        if (STRING_OF_LOCATION.has(name)) {
          const value = name === 'origin' ? origin : name === 'protocol' ? `${origin.split(':')[0]}:` : host;
          if (value) edits.push({ start: token.start, end: nextMember.end, text: literal(value) });
          continue;
        }
        if (MEMBER_OF_LOCATION.has(name)) {
          edits.push({ start: token.start, end: nextMember.end, text: `${LOC}.${name}` });
          continue;
        }
      }
      continue;
    }
    if (objectName === 'document' && memberName === 'location') {
      // document.location.hostname & friends: rewrite the member after it.
      const nextDot = tokens[i + 3];
      const nextMember = tokens[i + 4];
      if (nextDot && nextDot.type.label === '.' && nextMember && nextMember.type.label === 'name') {
        const name = nextMember.value;
        if (STRING_OF_LOCATION.has(name)) {
          const value = name === 'origin' ? origin : name === 'protocol' ? `${origin.split(':')[0]}:` : host;
          if (value) edits.push({ start: token.start, end: nextMember.end, text: literal(value) });
          continue;
        }
        if (MEMBER_OF_LOCATION.has(name)) {
          edits.push({ start: token.start, end: nextMember.end, text: `${LOC}.${name}` });
          continue;
        }
      }
      continue;
    }
    if (objectName === 'location') {
      if (STRING_OF_LOCATION.has(memberName)) {
        const value =
          memberName === 'origin' ? origin : memberName === 'protocol' ? `${origin.split(':')[0]}:` : host;
        if (value) edits.push({ start: token.start, end: member.end, text: literal(value) });
        continue;
      }
      if (MEMBER_OF_LOCATION.has(memberName)) {
        edits.push({ start: token.start, end: member.end, text: `${LOC}.${memberName}` });
      }
    }
  }

  if (!edits.length) return code;
  edits.sort((a, b) => a.start - b.start);
  let out = '';
  let cursor = 0;
  for (const edit of edits) {
    if (edit.start < cursor) continue;
    out += code.slice(cursor, edit.start) + edit.text;
    cursor = edit.end;
  }
  return out + code.slice(cursor);
}

/** Absolute URLs found in a script, for tests and diagnostics. */
export function jsUrls(code) {
  const found = [];
  for (const token of tokensOf(code)) {
    if (token.type.label !== 'string') continue;
    const absolute = absoluteUrlInString(token.value);
    if (absolute) found.push(absolute);
  }
  return found;
}

export { rewriteRef };
