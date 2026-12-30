/**
 * DNS for tunnelled workers.
 *
 * The leak this module exists for: a container's /etc/resolv.conf points at
 * Docker's embedded resolver 127.0.0.11, and dockerd answers those queries from
 * the *host's* namespace using the host's resolvers. The traffic goes through
 * the tunnel; the hostname does not. On a network with a filtering resolver the
 * user then gets the filter's block page instead of the site, and every hostname
 * is visible to the local network and the ISP.
 *
 * The fix is to remove 127.0.0.11 from the worker's resolver list and put real
 * upstream resolvers there instead: the worker shares the egress container's
 * network namespace, so those queries are routed through the tunnel by the
 * kernel, with no relay process and no extra capability.
 */

import fs from 'node:fs';

const DOCKER_EMBEDDED = '127.0.0.11';

export const DEFAULT_DNS_SERVERS = ['1.1.1.1', '9.9.9.9', '8.8.8.8'];

/** Reads `DNS = a, b` out of a WireGuard config, if the provider set one. */
export function parseDnsFromConf(text) {
  const servers = [];
  for (const line of String(text || '').split(/\r?\n/)) {
    const match = /^\s*DNS\s*=\s*(.+)$/i.exec(line);
    if (!match) continue;
    for (const entry of match[1].split(/[,\s]+/)) {
      const value = entry.trim();
      if (/^\d{1,3}(\.\d{1,3}){3}$/.test(value) || /^[0-9a-f:]+$/i.test(value)) servers.push(value);
    }
  }
  return servers;
}

export function chooseDnsServers({ confText = '', envValue = '' } = {}) {
  const fromEnv = String(envValue || '')
    .split(/[,\s]+/)
    .map((entry) => entry.trim())
    .filter(Boolean);
  if (fromEnv.length) return fromEnv;
  const fromConf = parseDnsFromConf(confText);
  if (fromConf.length) return fromConf;
  return [...DEFAULT_DNS_SERVERS];
}

export function renderResolvConf(servers) {
  const list = (servers || []).filter((server) => server && server !== DOCKER_EMBEDDED);
  return `${list.map((server) => `nameserver ${server}`).join('\n')}\noptions timeout:2 attempts:1 single-request\n`;
}

/** Nameservers currently configured for this process. */
export function readResolvServers(file = '/etc/resolv.conf') {
  try {
    const text = fs.readFileSync(file, 'utf8');
    return text
      .split('\n')
      .map((line) => /^\s*nameserver\s+(\S+)/i.exec(line))
      .filter(Boolean)
      .map((match) => match[1]);
  } catch {
    return [];
  }
}

/** True when Docker's embedded resolver is still in the list, i.e. the leak. */
export function hasDockerResolver(servers) {
  return (servers || []).some((server) => server === DOCKER_EMBEDDED || server.startsWith('127.0.0.11'));
}

export function describeDns(servers) {
  if (!servers || !servers.length) return 'no nameservers configured';
  return servers.join(', ');
}
