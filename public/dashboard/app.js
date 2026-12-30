const state = {
  token: localStorage.getItem('xsafe.token') || '',
  data: null,
  timer: null,
  detail: null,
};

const el = (id) => document.getElementById(id);

function toast(message, ms = 2200) {
  const node = el('toast');
  node.textContent = message;
  node.hidden = false;
  clearTimeout(node._timer);
  node._timer = setTimeout(() => {
    node.hidden = true;
  }, ms);
}

function bytes(n) {
  if (!Number.isFinite(n) || n <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const power = Math.min(Math.floor(Math.log(n) / Math.log(1024)), units.length - 1);
  return `${(n / 1024 ** power).toFixed(power === 0 ? 0 : 1)} ${units[power]}`;
}

function ago(iso) {
  if (!iso) return '';
  const diff = Date.now() - new Date(iso).getTime();
  if (!Number.isFinite(diff)) return '';
  const seconds = Math.round(diff / 1000);
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.round(hours / 24)}d ago`;
}

async function api(path, options = {}) {
  const headers = { ...(options.body ? { 'content-type': 'application/json' } : {}) };
  if (state.token) headers.authorization = `Bearer ${state.token}`;
  const response = await fetch(path, { ...options, headers });
  if (response.status === 401) {
    showAuth(true);
    throw new Error('unauthorized');
  }
  if (!response.ok) {
    const text = await response.text();
    let message = text.slice(0, 200);
    try {
      message = JSON.parse(text).error || message;
    } catch {
      /* plain text error */
    }
    throw new Error(message || `HTTP ${response.status}`);
  }
  return response.status === 204 ? null : response.json();
}

function showAuth(show) {
  el('auth').hidden = !show;
  el('main').hidden = show;
  if (show) el('token').focus();
}

function setGlobalStatus(ok, text) {
  const dot = el('global-status').querySelector('.dot');
  dot.classList.toggle('ok', ok === true);
  dot.classList.toggle('bad', ok === false);
  el('global-status-text').textContent = text;
}

function renderTotals(totals) {
  const items = [
    ['Configs', state.data.configs.filter((c) => c.online).length + '/' + state.data.configs.length],
    ['Active sessions', totals.active],
    ['Requests', totals.requests],
    ['Connections', totals.connects],
    ['Downloaded', bytes(totals.bytesDown)],
    ['Uploaded', bytes(totals.bytesUp)],
  ];
  el('totals').innerHTML = items
    .map(([label, value]) => `<div class="total"><div class="value">${value}</div><div class="label">${label}</div></div>`)
    .join('');
}

function renderConfigs(configs) {
  const container = el('configs');
  if (!configs.length) {
    container.innerHTML = `<p class="empty">No configs yet. Drop a WireGuard <code>.conf</code> file into <code>configs/</code>; it is provisioned within a few seconds.</p>`;
    return;
  }
  container.innerHTML = configs
    .map(
      (cfg) => `
      <div class="config" data-config="${cfg.id}">
        <div class="config-head">
          <span class="dot ${cfg.online ? 'ok' : 'bad'}"></span>
          <span class="config-id">${cfg.id}</span>
          <span class="muted">${cfg.label && cfg.label !== cfg.id ? cfg.label : ''}</span>
        </div>
        <div class="row"><span>worker</span><span>${cfg.online ? 'online' : 'offline'}</span></div>
        <div class="row"><span>sessions</span><span>${cfg.sessionCount}</span></div>
        <div class="row"><span>expected IP</span><span class="mono">${cfg.expectIp || '—'}</span></div>
        ${
          cfg.egress
            ? `<div class="row"><span>egress check</span><span class="${cfg.egress.state === 'ok' ? 'ok-text' : 'bad-text'}">${
                cfg.egress.state === 'ok'
                  ? `${cfg.egress.ip || '—'} ${cfg.egress.country || ''}`
                  : cfg.egress.state === 'leak'
                    ? 'LEAK — egress equals host IP'
                    : 'not verified'
              }</span></div>
              ${cfg.egress.changes ? `<div class="row"><span>normalised</span><span>${cfg.egress.changes}</span></div>` : ''}
              ${cfg.egress.dns ? `<div class="row"><span>dns</span><span class="${cfg.egress.dns.dockerEmbedded ? 'bad-text' : 'ok-text'}">${cfg.egress.dns.dockerEmbedded ? 'Docker resolver (leaks hostnames)' : cfg.egress.dns.summary}</span></div>` : ''}`
            : ''
        }
        ${cfg.online ? '' : `<div class="row"><span>error</span><span>${cfg.error || ''}</span></div>`}
        <div class="check" id="check-${cfg.id}"></div>
        <button class="ghost" data-action="check" data-config="${cfg.id}">Check egress IP</button>
      </div>`,
    )
    .join('');
}

function renderSessions(sessions) {
  const tbody = el('sessions').querySelector('tbody');
  el('sessions-empty').hidden = sessions.length > 0;
  tbody.innerHTML = sessions
    .map((s) => {
      const url = `/${s.config}/${s.hash}/`;
      const hosts = (s.topHosts || []).map((h) => `${h.host} <span class="muted">${h.count}</span>`).join(', ') || '—';
      return `<tr class="${s.revoked ? 'revoked' : ''}" data-hash="${s.hash}" data-config="${s.config}">
        <td>${s.config}</td>
        <td class="mono">${s.hash.slice(0, 10)}…</td>
        <td>${s.label || '—'}</td>
        <td title="${s.createdAt}">${ago(s.createdAt)}</td>
        <td title="${s.lastSeenAt}">${ago(s.lastSeenAt)}</td>
        <td class="num">${s.stats.requests}</td>
        <td class="num">${s.stats.connects}</td>
        <td class="num">${bytes(s.stats.bytesDown)}</td>
        <td>${hosts}</td>
        <td>
          <div class="row-actions">
            <button data-action="open" data-url="${url}">Open</button>
            <button class="ghost" data-action="copy" data-url="${url}">Copy URL</button>
            <button class="ghost" data-action="detail">History</button>
            ${s.revoked ? '' : '<button class="danger" data-action="revoke">Revoke</button>'}
            <button class="danger" data-action="delete">Delete</button>
          </div>
        </td>
      </tr>`;
    })
    .join('');
}

function renderNewSessionForm(configs) {
  const select = el('new-config');
  const previous = select.value;
  select.innerHTML = configs
    .map((c) => `<option value="${c.id}" ${c.online ? '' : 'disabled'}>${c.id}${c.online ? '' : ' (offline)'}</option>`)
    .join('');
  if (previous && configs.some((c) => c.id === previous)) select.value = previous;
}

async function refresh() {
  try {
    const data = await api('/api/overview');
    state.data = data;
    el('version').textContent = `v${data.version}${data.build && data.build !== 'unknown' ? ` · ${data.build}` : ''}`;
    const online = data.configs.filter((c) => c.online).length;
    setGlobalStatus(data.configs.length ? online > 0 : null, `${online}/${data.configs.length} configs online`);
    renderTotals(data.totals);
    renderConfigs(data.configs);
    renderSessions(data.sessions);
    renderNewSessionForm(data.configs);
    showAuth(false);
  } catch (err) {
    if (err.message !== 'unauthorized') {
      setGlobalStatus(false, err.message);
    }
  }
}

async function openDetail(configId, hash) {
  try {
    const data = await api(`/api/sessions/${configId}/${hash}`);
    state.detail = data.session;
    el('detail-panel').hidden = false;
    el('detail-title').textContent = `Session ${hash.slice(0, 10)}… on ${configId}`;
    const session = data.session;
    const history = (session.history || [])
      .map((entry) => `<div><span class="ts">${new Date(entry.ts).toLocaleString()}</span><span class="mono">${entry.host}${entry.path || ''}</span></div>`)
      .join('') || '<div class="muted">No history reported yet.</div>';
    const hosts = Object.entries(session.hosts || {})
      .sort((a, b) => b[1] - a[1])
      .map(([host, count]) => `<div><span class="ts">${count}×</span><span class="mono">${host}</span></div>`)
      .join('') || '<div class="muted">No hosts yet.</div>';
    el('detail-body').innerHTML = `
      <div class="totals">
        <div class="total"><div class="value">${session.stats.requests}</div><div class="label">requests</div></div>
        <div class="total"><div class="value">${session.stats.connects}</div><div class="label">connections</div></div>
        <div class="total"><div class="value">${bytes(session.stats.bytesDown)}</div><div class="label">down</div></div>
        <div class="total"><div class="value">${bytes(session.stats.bytesUp)}</div><div class="label">up</div></div>
      </div>
      <h3 style="font-size:13px;color:#8b98a7;margin:16px 0 6px">Hosts</h3>
      <div class="history">${hosts}</div>
      <h3 style="font-size:13px;color:#8b98a7;margin:16px 0 6px">History</h3>
      <div class="history">${history}</div>`;
    el('detail-panel').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  } catch (err) {
    toast(`Could not load session: ${err.message}`);
  }
}

document.addEventListener('click', async (event) => {
  const button = event.target.closest('button[data-action]');
  if (!button) return;
  const row = button.closest('tr');
  const configId = button.dataset.config || row?.dataset.config;
  const hash = row?.dataset.hash;

  try {
    switch (button.dataset.action) {
      case 'open':
        window.open(button.dataset.url, '_blank', 'noopener');
        break;
      case 'copy':
        await navigator.clipboard.writeText(location.origin + button.dataset.url);
        toast('Session URL copied');
        break;
      case 'detail':
        await openDetail(configId, hash);
        break;
      case 'revoke': {
        if (!confirm('Revoke this session? The URL stops working immediately.')) return;
        await api(`/api/sessions/${configId}/${hash}/revoke`, { method: 'POST' });
        toast('Session revoked');
        await refresh();
        break;
      }
      case 'delete': {
        if (!confirm('Delete this session record?')) return;
        await api(`/api/sessions/${configId}/${hash}`, { method: 'DELETE' });
        toast('Session deleted');
        await refresh();
        break;
      }
      case 'check': {
        const target = el(`check-${configId}`);
        target.className = 'check';
        target.textContent = 'checking…';
        const result = await api('/api/egress-check', { method: 'POST', body: JSON.stringify({ config: configId }) });
        const cfg = state.data.configs.find((c) => c.id === configId) || {};
        const ipOk = !cfg.expectIp || cfg.expectIp === result.ip;
        const countryOk = !cfg.expectCountry || cfg.expectCountry === result.country;
        target.className = `check ${ipOk && countryOk ? 'pass' : 'fail'}`;
        target.textContent = `${result.ip} ${result.country || ''} ${result.org || ''} (${result.ms} ms)${
          ipOk && countryOk ? ' — matches expected' : ' — does not match expected'
        }`;
        break;
      }
      default:
        break;
    }
  } catch (err) {
    toast(err.message);
  }
});

el('new-session').addEventListener('submit', async (event) => {
  event.preventDefault();
  try {
    const config = el('new-config').value;
    const label = el('new-label').value;
    const result = await api('/api/sessions', { method: 'POST', body: JSON.stringify({ config, label }) });
    el('new-label').value = '';
    await navigator.clipboard.writeText(location.origin + result.url).catch(() => {});
    toast(`Session created — URL copied: ${result.url}`);
    await refresh();
  } catch (err) {
    toast(err.message);
  }
});

el('auth-form').addEventListener('submit', (event) => {
  event.preventDefault();
  state.token = el('token').value.trim();
  localStorage.setItem('xsafe.token', state.token);
  refresh();
});

el('refresh').addEventListener('click', () => refresh());
el('detail-close').addEventListener('click', () => {
  el('detail-panel').hidden = true;
});

async function start() {
  if (state.token) {
    await refresh();
  } else {
    try {
      await api('/api/overview');
      await refresh();
    } catch {
      showAuth(true);
    }
  }
  state.timer = setInterval(refresh, 5000);
}

start();
