import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import Docker from 'dockerode';

import { config } from './env.js';
import { slugify, isConfigId } from './util.js';
import { normaliseConfig, describeChanges, summariseConfig, isFullTunnel } from './wireguard.js';

const POLL_MS = Math.max(2, Number(process.env.XSAFE_POLL_SECONDS || 5)) * 1000;
const NETWORK = process.env.XSAFE_NETWORK || 'xsafe';
const EGRESS_IMAGE = process.env.XSAFE_EGRESS_IMAGE || 'lscr.io/linuxserver/wireguard:latest';
const WORKER_IMAGE = process.env.XSAFE_IMAGE || 'xsafe-app';
const WORKER_PORT = Number(process.env.XSAFE_WORKER_PORT || 8081);

function log(event, data = {}) {
  console.log(JSON.stringify({ ts: new Date().toISOString(), role: 'provisioner', event, ...data }));
}

const labels = (extra = {}) => ({ 'xsafe.managed': 'true', ...extra });

function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex').slice(0, 16);
}

async function findContainer(docker, name) {
  const list = await docker.listContainers({ all: true, filters: { name: [`^/${name}$`] } });
  return list.find((entry) => entry.Names.includes(`/${name}`)) || null;
}

async function ensureRunning(docker, name) {
  const container = docker.getContainer(name);
  const info = await container.inspect();
  if (!info.State.Running) {
    await container.start().catch((err) => {
      if (err.statusCode !== 304) throw err;
    });
    log('container_started', { name });
  }
  return info;
}

async function removeContainer(docker, name) {
  try {
    const container = docker.getContainer(name);
    const info = await container.inspect();
    if (info.State.Running) await container.stop({ t: 5 }).catch(() => {});
    await container.remove({ force: true });
    log('container_removed', { name });
  } catch (err) {
    if (err.statusCode !== 404) throw err;
  }
}

async function ensureNetwork(docker) {
  const networks = await docker.listNetworks({ filters: { name: [NETWORK] } });
  if (networks.some((network) => network.Name === NETWORK)) return;
  await docker.createNetwork({ Name: NETWORK, Driver: 'bridge' });
  log('network_created', { network: NETWORK });
}

async function ensureInternalToken() {
  const file = config.internalTokenFile;
  try {
    const existing = (await fsp.readFile(file, 'utf8')).trim();
    if (existing.length >= 32) return existing;
  } catch {
    /* create below */
  }
  const token = crypto.randomBytes(32).toString('hex');
  await fsp.mkdir(path.dirname(file), { recursive: true });
  await fsp.writeFile(file, `${token}\n`, { mode: 0o600 });
  log('internal_token_created', { file });
  return token;
}

/** Host paths for the bind mounts, read from this container's own mounts. */
async function hostPaths(docker) {
  const found = { data: process.env.XSAFE_HOST_DATA_DIR || '', configs: process.env.XSAFE_HOST_CONFIGS_DIR || '' };
  try {
    const self = await docker.getContainer(process.env.HOSTNAME).inspect();
    for (const mount of self.Mounts || []) {
      if (mount.Destination === '/data') found.data = mount.Source;
      if (mount.Destination === '/configs') found.configs = mount.Source;
    }
  } catch (err) {
    log('self_inspect_failed', { error: err.message });
  }
  if (!found.data || !found.configs) {
    throw new Error('could not resolve host paths for /data and /configs; set XSAFE_HOST_DATA_DIR and XSAFE_HOST_CONFIGS_DIR');
  }
  return found;
}

async function ensureEgress(docker, { id, hostConfigFile, network, confSha }) {
  const name = `xsafe-egress-${id}`;
  const existing = await findContainer(docker, name);
  if (existing) {
    if (existing.Labels?.['xsafe.conf-sha'] === confSha) {
      await ensureRunning(docker, name);
      return { name, created: false };
    }
    log('egress_reconfigured', { name, reason: 'config file changed' });
    await removeContainer(docker, name);
  }

  const container = await docker.createContainer({
    name,
    Image: EGRESS_IMAGE,
    Labels: labels({ 'xsafe.role': 'egress', 'xsafe.config': id, 'xsafe.conf-sha': confSha }),
    Env: ['PUID=1000', 'PGID=1000', 'TZ=Etc/UTC'],
    HostConfig: {
      Binds: [`${hostConfigFile}:/config/wg_confs/wg0.conf:ro`],
      CapAdd: ['NET_ADMIN', 'SYS_MODULE'],
      Sysctls: { 'net.ipv4.conf.all.src_valid_mark': '1' },
      RestartPolicy: { Name: 'unless-stopped' },
      NetworkMode: network,
    },
  });
  await container.start();
  log('egress_created', { name, config: id });
  return { name, created: true };
}

async function ensureWorker(docker, { id, egressName, hostData, token, egressSha }) {
  const name = `xsafe-worker-${id}`;
  const existing = await findContainer(docker, name);
  if (existing) {
    if (existing.Labels?.['xsafe.egress-sha'] === egressSha) {
      await ensureRunning(docker, name);
      return name;
    }
    await removeContainer(docker, name);
  }

  const container = await docker.createContainer({
    name,
    Image: WORKER_IMAGE,
    Labels: labels({ 'xsafe.role': 'worker', 'xsafe.config': id, 'xsafe.egress-sha': egressSha }),
    Env: [
      'XSAFE_ROLE=worker',
      `XSAFE_CONFIG=${id}`,
      `PORT=${WORKER_PORT}`,
      'XSAFE_DATA_DIR=/data',
      'XSAFE_CONFIGS_DIR=/configs',
      `XSAFE_INTERNAL_TOKEN=${token}`,
    ],
    HostConfig: {
      Binds: [`${hostData}:/data`],
      NetworkMode: `container:${egressName}`,
      RestartPolicy: { Name: 'unless-stopped' },
    },
  });
  await container.start();
  log('worker_created', { name, config: id });
  return name;
}

let cachedHostIp = { ip: '', at: 0 };

/** The host's own public IP, measured from the provisioner's namespace. */
async function hostEgressIp() {
  if (cachedHostIp.ip && Date.now() - cachedHostIp.at < 5 * 60 * 1000) return cachedHostIp.ip;
  for (const url of ['https://api.ipify.org?format=json', 'https://ipinfo.io/json']) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(8000) });
      if (!response.ok) continue;
      const body = await response.json();
      if (body.ip) {
        cachedHostIp = { ip: body.ip, at: Date.now() };
        return body.ip;
      }
    } catch {
      /* try the next source */
    }
  }
  return '';
}

/**
 * Never trust that the tunnel carries traffic. Ask the worker, which lives in
 * the egress container's namespace, what IP it egresses from, and compare it
 * with the host's. Equal means the config is not active.
 */
async function verifyEgress({ id, token, confSha, changes, summary }) {
  const statusFile = path.join(config.dataDir, `egress-${id}.json`);
  let previous = null;
  try {
    previous = JSON.parse(fs.readFileSync(statusFile, 'utf8'));
  } catch {
    previous = null;
  }
  const fresh = previous && previous.confSha === confSha && Date.now() - new Date(previous.checkedAt).getTime() < 10 * 60 * 1000;
  if (fresh && previous.state === 'ok') return previous;

  const hostIp = await hostEgressIp();
  const url = `http://xsafe-egress-${id}:${WORKER_PORT}/internal/egress-check`;
  let result = null;
  let error = '';
  for (let attempt = 0; attempt < 10; attempt += 1) {
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'x-xsafe-internal': token, 'content-type': 'application/json' },
        body: '{}',
        signal: AbortSignal.timeout(9000),
      });
      if (response.ok) {
        result = await response.json();
        break;
      }
      error = `HTTP ${response.status}`;
    } catch (err) {
      error = err.message;
    }
    await new Promise((resolve) => setTimeout(resolve, 4000));
  }

  const base = {
    config: id,
    confSha,
    hostIp,
    changes: describeChanges(changes),
    endpoint: summary.endpoint,
    allowedIps: summary.allowedIps,
    checkedAt: new Date().toISOString(),
  };

  let status;
  if (!result?.ip) {
    status = { ...base, state: 'unknown', error: error || 'the egress check did not answer' };
  } else if (hostIp && result.ip === hostIp) {
    status = {
      ...base,
      state: 'leak',
      ip: result.ip,
      country: result.country || '',
      error: 'egress IP equals the host IP: the tunnel is not carrying traffic',
    };
  } else {
    status = { ...base, state: 'ok', ip: result.ip, country: result.country || '', org: result.org || '' };
  }

  await fsp.mkdir(config.dataDir, { recursive: true });
  await fsp.writeFile(statusFile, `${JSON.stringify(status, null, 2)}\n`);
  log(status.state === 'ok' ? 'egress_verified' : status.state === 'leak' ? 'egress_leak_detected' : 'egress_check_unknown', {
    config: id,
    ip: status.ip,
    hostIp,
    error: status.error,
  });
  return status;
}

/**
 * The socket is either absent (ENOENT: not mounted) or unreadable (EACCES: the
 * process is not in the docker group). They need different fixes, so they get
 * different messages. Neither one exits: a crash loop prints the same line
 * forever and hides the cause.
 */
async function waitForDocker(docker, socketPath) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await docker.ping();
      if (attempt > 0) log('docker_connected', { socketPath });
      return true;
    } catch (err) {
      const code = err.code || '';
      if (code === 'ENOENT') {
        log('docker_socket_missing', {
          socketPath,
          error: err.message,
          fix: 'the socket is not mounted into this container: mount /var/run/docker.sock at the same path',
        });
      } else if (code === 'EACCES') {
        log('docker_socket_denied', {
          socketPath,
          error: err.message,
          fix: 'the socket exists but this user cannot open it: start with ./scripts/up.sh so XSAFE_DOCKER_GID is set and the entrypoint joins that group',
        });
      } else {
        log('docker_unavailable', { socketPath, error: err.message });
      }
      await new Promise((resolve) => setTimeout(resolve, 30000));
    }
  }
}

async function prune(docker, keepIds) {
  const list = await docker.listContainers({ all: true, filters: { label: ['xsafe.managed=true'] } });
  for (const entry of list) {
    const id = entry.Labels?.['xsafe.config'];
    if (!id || keepIds.has(id)) continue;
    await removeContainer(docker, entry.Names[0].replace(/^\//, ''));
  }
}

async function reconcile(docker, ctx) {
  const files = fs
    .readdirSync(config.configsDir)
    .filter((file) => file.toLowerCase().endsWith('.conf'))
    .sort();

  const keep = new Set();
  for (const file of files) {
    const id = slugify(file);
    if (id === 'direct') {
      log('config_skipped', { file, reason: "'direct' is the built-in no-tunnel config" });
      continue;
    }
    if (!isConfigId(id)) {
      log('config_skipped', { file, reason: 'name does not slugify to a valid id' });
      continue;
    }
    keep.add(id);
    try {
      // Normalise before anything runs: Proton configs that pin a routing table
      // silently egress from the host otherwise (SPEC §6.1).
      const original = fs.readFileSync(path.join(config.configsDir, file), 'utf8');
      const { text: normalised, changes } = normaliseConfig(original);
      const summary = summariseConfig(normalised);
      const wgDir = path.join(config.dataDir, 'wg');
      await fsp.mkdir(wgDir, { recursive: true });
      const normalisedFile = path.join(wgDir, `${id}.conf`);
      await fsp.writeFile(normalisedFile, normalised, { mode: 0o600 });
      const confSha = crypto.createHash('sha256').update(normalised).digest('hex').slice(0, 16);

      if (changes.length) {
        log('config_normalised', { config: id, changes: describeChanges(changes), removedLines: changes.length });
      }
      if (!isFullTunnel(summary)) {
        log('config_not_full_tunnel', { config: id, allowedIps: summary.allowedIps });
      }

      const egress = await ensureEgress(docker, {
        id,
        hostConfigFile: `${ctx.hostData}/wg/${id}.conf`,
        network: ctx.network,
        confSha,
      });
      await ensureWorker(docker, {
        id,
        egressName: egress.name,
        hostData: ctx.hostData,
        token: ctx.token,
        egressSha: confSha,
      });
      await verifyEgress({ id, token: ctx.token, confSha, changes, summary });
    } catch (err) {
      log('config_failed', { config: id, error: err.message });
    }
  }
  await prune(docker, keep);
}

async function main() {
  // /configs is read-only input: never create or write it, and never die if it
  // is missing or immutable.
  try {
    await fsp.access(config.configsDir, fs.constants.R_OK);
  } catch {
    log('configs_unreadable', { dir: config.configsDir, note: 'provisioning nothing until it is mounted' });
  }
  await fsp.mkdir(config.dataDir, { recursive: true });
  const token = await ensureInternalToken();

  const socketPath = process.env.DOCKER_SOCKET || '/var/run/docker.sock';
  const docker = new Docker({ socketPath });
  const connected = await waitForDocker(docker, socketPath);
  if (!connected) return;

  await ensureNetwork(docker);
  const paths = await hostPaths(docker);
  log('provisioner_ready', { configsDir: config.configsDir, poll: POLL_MS / 1000 });

  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      await reconcile(docker, { hostConfigs: paths.configs, hostData: paths.data, network: NETWORK, token });
    } catch (err) {
      log('reconcile_failed', { error: err.message });
    } finally {
      running = false;
    }
  };

  await tick();
  const timer = setInterval(tick, POLL_MS);
  process.on('SIGTERM', () => {
    clearInterval(timer);
    process.exit(0);
  });
  process.on('SIGINT', () => {
    clearInterval(timer);
    process.exit(0);
  });
}

if (process.argv[1] && process.argv[1].endsWith('provisioner.js')) {
  main().catch((err) => {
    log('fatal', { error: err.message });
    process.exit(1);
  });
}

export { reconcile, ensureEgress, ensureWorker, sha256File };
