/*
 * The xsafe toolbar, for pages the rewriting engine serves.
 *
 * The Ultraviolet path renders its toolbar in the launcher shell, above an
 * iframe. A rewritten page has no shell: the document is the page. So the bar
 * is injected into the document itself, inside a shadow root so a page's own
 * CSS cannot restyle it, and it talks to the same session endpoints the
 * launcher's bar talks to.
 *
 * Frames never get one: only the top document shows a toolbar.
 */
(function () {
  if (window.top !== window) return;
  var cfg = window.__xsafe || {};
  var base = cfg.base || '';
  var parts = String(base).split('/').filter(Boolean);
  var config = parts[0] || '';
  var session = parts[parts.length - 1] || '';
  if (!config || !session) return;
  // Absolute, not relative: a relative path resolves against the page's own
  // proxied URL and lands inside the site's path, where nothing serves it.
  var endpoint = location.origin + base + '/_blocker';
  var HIDDEN_KEY = 'xsafe-bar-hidden';

  function pretty(url) {
    return String(url || '').replace(/^[a-z]+:\/\//i, '');
  }

  function el(tag, attrs, text) {
    var node = document.createElement(tag);
    for (var key in attrs || {}) {
      if (key === 'class') node.className = attrs[key];
      else if (key === 'title') node.title = attrs[key];
      else node.setAttribute(key, attrs[key]);
    }
    if (text) node.textContent = text;
    return node;
  }

  var host = document.createElement('div');
  host.id = 'xsafe-toolbar';
  host.setAttribute('data-xsafe', 'toolbar');
  var root = host.attachShadow({ mode: 'open' });
  var style = document.createElement('style');
  style.textContent = [
    ':host{all:initial}',
    '.bar{position:fixed;top:0;left:0;right:0;z-index:2147483647;display:flex;align-items:center;gap:.4rem;',
    'padding:.35rem .5rem;background:#0b0f14;color:#e6edf3;font:13px/1.3 system-ui,sans-serif;',
    'box-shadow:0 1px 0 rgba(255,255,255,.08),0 2px 10px rgba(0,0,0,.45)}',
    '.brand{font-weight:700;color:#58a6ff;padding:0 .25rem}',
    'form{display:flex;align-items:center;gap:.25rem;flex:1 1 auto;min-width:0}',
    'button{background:#161b22;color:#e6edf3;border:1px solid #30363d;border-radius:6px;padding:.25rem .45rem;font:inherit;cursor:pointer}',
    'button:hover{background:#21262d}',
    'input{flex:1 1 auto;min-width:0;background:#0d1117;color:#e6edf3;border:1px solid #30363d;border-radius:6px;padding:.3rem .5rem;font:inherit}',
    '.levels{display:flex;gap:.2rem}',
    '.level{font-size:12px;padding:.2rem .4rem}',
    '.level.active{background:#1f6feb;border-color:#1f6feb}',
    '.level:disabled{opacity:.5;cursor:default}',
    '.shield.off{opacity:.55}',
    '.badge{font-size:11px;color:#9aa7b4;white-space:nowrap}',
    '.handle{position:fixed;top:0;left:0;z-index:2147483647;background:#0b0f14;color:#58a6ff;',
    'border:1px solid #30363d;border-top:0;border-radius:0 0 6px 0;padding:.15rem .45rem;font:12px system-ui;cursor:pointer}',
    '[hidden]{display:none !important}',
  ].join('');
  root.appendChild(style);

  var bar = el('header', { class: 'bar' });
  bar.appendChild(el('span', { class: 'brand' }, 'xsafe'));

  var form = el('form', { autocomplete: 'off' });
  var back = el('button', { type: 'button', class: 'icon', title: 'Back' }, '\u2190');
  var reload = el('button', { type: 'button', class: 'icon', title: 'Reload' }, '\u21bb');
  var input = el('input', { id: 'address', name: 'address', spellcheck: 'false', placeholder: 'address or search' });
  input.value = pretty(cfg.page || location.href);
  form.appendChild(back);
  form.appendChild(reload);
  form.appendChild(input);
  bar.appendChild(form);

  var shield = el('button', { type: 'button', class: 'icon shield', title: 'Ad blocker' }, '\u{1F6E1}');
  var levels = el('div', { class: 'levels', role: 'group', 'aria-label': 'blocker level' });
  var standard = el('button', { type: 'button', class: 'level', 'data-level': 'standard' }, 'Standard');
  var aggressive = el('button', { type: 'button', class: 'level', 'data-level': 'aggressive' }, 'Aggressive');
  levels.appendChild(standard);
  levels.appendChild(aggressive);
  var blocked = el('span', { class: 'badge' }, '0 blocked');
  var hide = el('button', { type: 'button', class: 'icon', title: 'Hide toolbar (Alt+Shift+X)' }, '\u25B2');
  bar.appendChild(shield);
  bar.appendChild(levels);
  bar.appendChild(blocked);
  bar.appendChild(hide);
  bar.appendChild(el('span', { class: 'badge' }, config));
  bar.appendChild(el('span', { class: 'badge' }, 'session ' + session.slice(0, 6)));

  var handle = el('button', { type: 'button', class: 'handle', title: 'Show toolbar (Alt+Shift+X)' }, 'xsafe');
  handle.hidden = true;

  root.appendChild(bar);
  root.appendChild(handle);

  function mount() {
    if (document.getElementById('xsafe-toolbar')) return;
    (document.body || document.documentElement).appendChild(host);
  }
  if (document.body) mount();
  else document.addEventListener('DOMContentLoaded', mount, { once: true });

  function setHidden(hidden) {
    bar.hidden = hidden;
    handle.hidden = !hidden;
    try {
      if (hidden) localStorage.setItem(HIDDEN_KEY, '1');
      else localStorage.removeItem(HIDDEN_KEY);
    } catch (error) {
      /* private mode */
    }
  }
  try {
    setHidden(localStorage.getItem(HIDDEN_KEY) === '1');
  } catch (error) {
    /* starts visible */
  }
  hide.addEventListener('click', function () {
    setHidden(true);
  });
  handle.addEventListener('click', function () {
    setHidden(false);
  });
  window.addEventListener(
    'keydown',
    function (event) {
      if (event.altKey && event.shiftKey && (event.key === 'X' || event.key === 'x')) {
        event.preventDefault();
        setHidden(!bar.hidden);
      }
    },
    true,
  );

  function render(state) {
    var enabled = state.enabled !== false;
    var level = state.level === 'aggressive' ? 'aggressive' : 'standard';
    shield.setAttribute('aria-pressed', String(enabled));
    shield.classList.toggle('off', !enabled);
    shield.title = enabled ? 'Ad blocker: on, ' + level : 'Ad blocker: off';
    standard.classList.toggle('active', enabled && level === 'standard');
    aggressive.classList.toggle('active', enabled && level === 'aggressive');
    standard.disabled = !enabled;
    aggressive.disabled = !enabled;
    blocked.textContent = (Number(state.blocked) || 0) + ' blocked';
  }

  function read() {
    fetch(endpoint, { cache: 'no-store', credentials: 'same-origin' })
      .then(function (response) {
        return response.ok ? response.json() : null;
      })
      .then(function (state) {
        if (state) render(state);
      })
      .catch(function () {
        /* the bar still works without the count */
      });
  }

  function save(patch) {
    render({ enabled: patch.enabled !== undefined ? patch.enabled : true, level: patch.level || 'standard', blocked: 0 });
    fetch(endpoint, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(patch),
    })
      .then(function (response) {
        return response.ok ? response.json() : null;
      })
      .then(function (state) {
        if (state) render(state);
        else read();
      })
      .catch(read);
  }

  function go(value) {
    var target = String(value || '').trim();
    if (!target) return;
    if (!/^[a-z][a-z0-9+.-]*:/i.test(target)) target = 'https://' + target.replace(/^\/+/, '');
    var compose = window.__xsafeCompose;
    var path = compose && typeof compose.rwPath === 'function' ? compose.rwPath(config, session, target) : '';
    if (!path) return;
    location.href = location.origin + path;
  }

  form.addEventListener('submit', function (event) {
    event.preventDefault();
    go(input.value);
  });
  back.addEventListener('click', function () {
    history.back();
  });
  reload.addEventListener('click', function () {
    location.reload();
  });
  shield.addEventListener('click', function () {
    var enabled = shield.getAttribute('aria-pressed') !== 'true';
    save({ enabled: enabled });
  });
  levels.addEventListener('click', function (event) {
    var button = event.target.closest ? event.target.closest('.level') : null;
    if (!button || button.disabled) return;
    save({ level: button.dataset.level });
  });

  read();
})();
