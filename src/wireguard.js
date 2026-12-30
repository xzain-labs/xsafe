/**
 * WireGuard config normalisation.
 *
 * Proton (and other providers that ship their own desktop app) emit configs
 * with `Table = 51820` and `PostUp` rules that send DNS to 1.1.1.1 / 1.0.0.1
 * through the main table. That pairing only works inside their app, which adds
 * the matching `ip rule` entries. Under plain `wg-quick` the routes land in
 * table 51820 with no rule pointing at it, so the container keeps using its
 * default route and egresses from the host: everything looks fine and the exit
 * IP is the server's own. That is the failure this module removes.
 *
 * Policy: routes go to `main`, and nothing is allowed to route around the
 * tunnel. A config that pins a table or bypasses the tunnel for DNS is
 * rewritten, and the rewrite is recorded so the dashboard can say so.
 */

const TABLE_LINE = /^\s*Table\s*=/i;
const BYPASS_RULE = /^\s*(PostUp|PostDown|PreUp|PreDown)\s*=.*(ip\s+rule|ip\s+route|iptables|nft)\b/i;

export function parseSections(text) {
  const sections = [];
  let current = { name: 'top', lines: [] };
  for (const line of String(text).split(/\r?\n/)) {
    const trimmed = line.trim();
    if (/^\[.+\]$/.test(trimmed)) {
      sections.push(current);
      current = { name: trimmed.slice(1, -1).toLowerCase(), lines: [] };
      continue;
    }
    current.lines.push(line);
  }
  sections.push(current);
  return sections.filter((section) => section.lines.length || section.name !== 'top');
}

/**
 * Returns { text, changes } where `changes` lists what was removed and why.
 * Idempotent: normalising a normalised config changes nothing.
 */
export function normaliseConfig(text) {
  const changes = [];
  const kept = [];

  for (const line of String(text).split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) {
      kept.push(line);
      continue;
    }
    if (TABLE_LINE.test(trimmed)) {
      changes.push({ kind: 'table-removed', line: trimmed });
      continue;
    }
    if (BYPASS_RULE.test(trimmed)) {
      // Provider app glue: ip rules/routes that route around the tunnel, and
      // firewall calls that assume the provider's own network setup.
      changes.push({ kind: 'bypass-rule-removed', line: trimmed });
      continue;
    }
    kept.push(line);
  }

  // Collapse runs of blank lines left behind by removals.
  const text2 = kept
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/\n+$/, '')
    .concat('\n');

  return { text: text2, changes };
}

export function describeChanges(changes) {
  const kinds = new Set(changes.map((change) => change.kind));
  const parts = [];
  if (kinds.has('table-removed')) parts.push('custom routing table removed (routes go to main)');
  if (kinds.has('bypass-rule-removed')) parts.push('provider app ip-rule/firewall hooks removed (nothing may route around the tunnel)');
  return parts.join('; ');
}

/** Reads the interesting fields without ever exposing the private key. */
export function summariseConfig(text) {
  const summary = { address: '', endpoint: '', allowedIps: '', mtu: '', table: '' };
  let section = '';
  for (const line of String(text).split(/\r?\n/)) {
    const trimmed = line.trim();
    const header = /^\[(.+)\]$/.exec(trimmed);
    if (header) {
      section = header[1].toLowerCase();
      continue;
    }
    const pair = /^([A-Za-z]+)\s*=\s*(.*)$/.exec(trimmed);
    if (!pair) continue;
    const [, key, value] = pair;
    const lower = key.toLowerCase();
    if (lower === 'address') summary.address = value;
    if (lower === 'endpoint') summary.endpoint = value;
    if (lower === 'allowedips') summary.allowedIps = value;
    if (lower === 'mtu') summary.mtu = value;
    if (lower === 'table' && section === 'interface') summary.table = value;
  }
  return summary;
}

/** A config is only a full-tunnel config if it claims all traffic. */
export function isFullTunnel(summary) {
  return /0\.0\.0\.0\/0/.test(summary.allowedIps || '');
}
