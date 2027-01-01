import { parse, tokenizer } from 'acorn';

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

const NAVIGABLE = new Set(['window', 'self', 'globalThis', 'top', 'parent', 'location']);

function patternNames(node, out) {
  if (!node) return out;
  switch (node.type) {
    case 'Identifier':
      out.push(node.name);
      break;
    case 'ObjectPattern':
      for (const property of node.properties) {
        patternNames(property.type === 'RestElement' ? property.argument : property.value, out);
      }
      break;
    case 'ArrayPattern':
      for (const element of node.elements) patternNames(element, out);
      break;
    case 'RestElement':
      patternNames(node.argument, out);
      break;
    case 'AssignmentPattern':
      patternNames(node.left, out);
      break;
    default:
      break;
  }
  return out;
}

/**
 * The names a scope binds, for deciding whether an identifier belongs to the
 * page. A binding is visible only inside the region its declaration covers: a
 * block's let/const/class is not visible after the block closes, and a
 * function's parameters and hoisted vars are visible throughout it.
 */
function functionScopeNames(node) {
  const names = new Set();
  for (const parameter of node.params || []) patternNames(parameter, []).forEach((n) => names.add(n));
  const visit = (child) => {
    if (!child || typeof child.type !== 'string') return;
    if (child.type === 'VariableDeclaration') {
      if (child.kind === 'var') {
        for (const declaration of child.declarations) patternNames(declaration.id, []).forEach((n) => names.add(n));
      }
    } else if (child.type === 'FunctionDeclaration') {
      if (child.id) names.add(child.id.name);
    }
    if (child.type === 'FunctionDeclaration' || child.type === 'FunctionExpression' || child.type === 'ArrowFunctionExpression') {
      return; // a nested function's body is its own scope
    }
    for (const key of Object.keys(child)) {
      if (key === 'start' || key === 'end' || key === 'loc' || key === 'range') continue;
      const value = child[key];
      if (Array.isArray(value)) value.forEach(visit);
      else if (value && typeof value.type === 'string') visit(value);
    }
  };
  if (node.body) visit(node.body);
  return names;
}

function blockScopeNames(node) {
  const names = new Set();
  for (const statement of node.body || []) {
    if (statement.type === 'VariableDeclaration') {
      // A var inside a block belongs to the function, not to the block.
      if (statement.kind === 'var') continue;
      for (const declaration of statement.declarations) patternNames(declaration.id, []).forEach((n) => names.add(n));
    } else if ((statement.type === 'ClassDeclaration' || statement.type === 'FunctionDeclaration') && statement.id) {
      names.add(statement.id.name);
    }
  }
  return names;
}

function programScopeNames(node) {
  const names = new Set();
  for (const statement of node.body || []) {
    if (statement.type === 'VariableDeclaration') {
      // A global `var location` (or window, self, top, parent, globalThis) does
      // not hide the native property in Chrome, so it is not a binding here.
      if (statement.kind === 'var') continue;
      for (const declaration of statement.declarations) patternNames(declaration.id, []).forEach((n) => names.add(n));
    } else if (statement.type === 'ClassDeclaration') {
      if (statement.id) names.add(statement.id.name);
    } else if (statement.type === 'FunctionDeclaration') {
      if (statement.id && !NAVIGABLE.has(statement.id.name)) names.add(statement.id.name);
    } else if (statement.type === 'ImportDeclaration') {
      for (const specifier of statement.specifiers) names.add(specifier.local.name);
    }
  }
  return names;
}

function scopeNamesFor(node) {
  if (node.type === 'Program') return programScopeNames(node);
  if (node.type === 'BlockStatement') return blockScopeNames(node);
  if (node.type === 'CatchClause') {
    const names = new Set();
    if (node.param) patternNames(node.param, []).forEach((n) => names.add(n));
    return names;
  }
  if (node.type === 'FunctionDeclaration' || node.type === 'FunctionExpression' || node.type === 'ArrowFunctionExpression') {
    return functionScopeNames(node);
  }
  return null;
}

/**
 * A bare `location = value` or `window.location = value` is a navigation that
 * never touches a member we can redirect: the assignment goes straight to the
 * native Location object, which is unforgeable. Rewriting the statement into a
 * call is the only way to route a value the page assembles at runtime, so the
 * parse tree is used to find each assignment and replace the whole expression.
 * A file that does not parse is left to the token pass below.
 */
function locationAssignmentEdits(code, tree) {
  // A file with no "location" in it cannot contain one of these assignments.
  if (!code.includes('location')) return [];

  const edits = [];
  const frameOf = (node) => {
    if (!node) return null;
    if (node.type === 'Identifier' && node.name === 'location') return 'self';
    if (
      node.type === 'MemberExpression' &&
      !node.computed &&
      node.property.type === 'Identifier' &&
      node.property.name === 'location'
    ) {
      const object = node.object;
      if (object.type !== 'Identifier') return null;
      if (object.name === 'window' || object.name === 'self' || object.name === 'document') return 'self';
      if (object.name === 'top' || object.name === 'parent') return object.name;
    }
    return null;
  };

  const scopeStack = [];
  const owns = (name) => scopeStack.some((bound) => bound.has(name));
  const walk = (node) => {
    if (!node || typeof node.type !== 'string') return;
    const scopeNames = scopeNamesFor(node);
    if (scopeNames) scopeStack.push(scopeNames);
    const finish = (result) => {
      if (scopeNames) scopeStack.pop();
      return result;
    };
    if (node.type === 'AssignmentExpression' && node.operator === '=') {
      const frame = frameOf(node.left);
      const objectName = node.left.type === 'MemberExpression' && node.left.object.type === 'Identifier' ? node.left.object.name : null;
      if (frame && !owns('location') && (!objectName || !owns(objectName))) {
        // A chain (`top.location = parent.location = target`) has to be taken
        // apart: leaving the inner assignment inside the replacement lets it
        // fire a real request even though the outer one is routed.
        const frames = [frame];
        let tail = node.right;
        while (tail.type === 'AssignmentExpression' && tail.operator === '=' && frameOf(tail.left)) {
          frames.push(frameOf(tail.left));
          tail = tail.right;
        }
        const value = code.slice(tail.start, tail.end);
        let text;
        if (frames.length === 1) {
          text =
            frame === 'self'
              ? `(self.__xsafe&&self.__xsafe.navigate||function(v){location.href=v})(${value})`
              : `(self.__xsafe&&self.__xsafe.navigateFrame||function(f,v){f.location.href=v})(${frame}, ${value})`;
        } else {
          const calls = frames
            .map((target) =>
              target === 'self'
                ? `(self.__xsafe&&self.__xsafe.navigate||function(v){location.href=v})(__xsafeValue)`
                : `(self.__xsafe&&self.__xsafe.navigateFrame||function(f,v){f.location.href=v})(${target}, __xsafeValue)`,
            )
            .join(';');
          text = `(function(__xsafeValue){${calls}})(${value})`;
        }
        edits.push({ start: node.start, end: node.end, text });
      }
    }
    for (const key of Object.keys(node)) {
      if (key === 'start' || key === 'end' || key === 'loc' || key === 'range') continue;
      const value = node[key];
      if (Array.isArray(value)) {
        for (const item of value) walk(item);
      } else if (value && typeof value.type === 'string') {
        walk(value);
      }
    }
    return finish();
  };

  walk(tree);
  return edits;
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
export function rewriteJs(code, { base = '', pageUrl = '', selfOrigin = '' } = {}) {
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
  // A rewritten URL literal has to stay a valid absolute URL: page code hands
  // these strings to `new URL(…)`, and a relative path there throws. When the
  // request's own origin is known, the rewrite carries it.
  const urlPrefix = selfOrigin ? `${selfOrigin}${base}` : base;

  // A string handed to `new URL(…)` is not a URL the page will fetch: it is an
  // argument the constructor parses, and the constructor requires an absolute
  // URL. Rewriting one into a relative path made it throw `Invalid URL` — as
  // the base of `new URL(a, "https://a")` and as the argument of `new URL(s)`
  // — and the module died before it wired any handler. These stay absolute;
  // the shim proxies them when the page actually requests them.
  const baseStrings = new Set();
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token.type.label !== 'name' || token.value !== 'URL') continue;
    const next = tokens[i + 1];
    if (!next || next.type.label !== '(') continue;
    const previous = tokens[i - 1];
    // `new` is a keyword token, so its label is "new", not "name".
    const isConstructor = previous && (previous.type.label === 'new' || (previous.type.label === 'name' && previous.value === 'new'));
    const isMember = previous && (previous.type.label === '.' || previous.type.label === '?.');
    if (!isConstructor && !isMember) continue;
    let depth = 0;
    for (let j = i + 1; j < tokens.length; j += 1) {
      const inner = tokens[j];
      const label = inner.type.label;
      if (label === '(' || label === '[' || label === '{') depth += 1;
      else if (label === ')' || label === ']' || label === '}') {
        depth -= 1;
        if (depth === 0) break;
      } else if (label === 'string' || label === 'template') baseStrings.add(j);
    }
  }

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];

    if (token.type.label === 'string') {
      if (baseStrings.has(i)) continue;
      const absolute = absoluteUrlInString(token.value);
      if (!absolute) continue;
      const encoded = urlPrefix ? `${urlPrefix}${encodeUrl(absolute) || ''}` : encodeUrl(absolute);
      if (!encoded) continue;
      const quote = quoteOf(code.slice(token.start, token.end));
      edits.push({ start: token.start, end: token.end, text: `${quote}${encoded}${quote}` });
      continue;
    }

    if (token.type.label === 'template') {
      if (baseStrings.has(i)) continue;
      // Only whole quasis: absolute URLs inside a template literal, no
      // attempt to rewrite the interpolated parts.
      const raw = code.slice(token.start, token.end);
      if (!/https?:\/\//i.test(raw)) continue;
      const replaced = raw.replace(/https?:\/\/[^\s'"`<>\\]+/gi, (match) => {
        const encoded = encodeUrl(match);
        return encoded ? (urlPrefix ? `${urlPrefix}${encoded}` : encoded) : match;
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

  const parseOptions = { ecmaVersion: 'latest', allowHashBang: true, allowAwaitOutsideFunction: true };
  let tree = null;
  try {
    tree = parse(code, { ...parseOptions, sourceType: 'script', allowReturnOutsideFunction: true });
  } catch {
    // An ES module does not parse as a script. Without this the whole rewrite
    // is skipped on every module page, which is a bigger hole than any single
    // assignment form.
    try {
      tree = parse(code, { ...parseOptions, sourceType: 'module' });
    } catch {
      tree = null;
    }
  }
  if (tree) {
    edits.push(...locationAssignmentEdits(code, tree));

  }
  if (!edits.length) return code;
  // A zero-width insert sorts before a replacement that starts at the same
  // place, so a prologue is never dropped by an edit on the first statement.
  edits.sort((a, b) => a.start - b.start || a.end - b.end);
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
