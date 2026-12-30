import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import Docker from 'dockerode';

import { config } from './env.js';
import { slugify, isConfigId } from './util.js';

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

async function ensureEgress(docker, { id, file, hostConfigs, network, confSha }) {
  const name = `xsafe-egress-${id}`;
  const existing = await findContainer(docker, name);
  if (existing) {
    if (existing.Labels?.['xsafe.conf-sha'] === confSha) {
      await ensureRunning(docker, name);
      return name;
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
      Binds: [`${hostConfigs}/${file}:/config/wg_confs/wg0.conf:ro`],
      CapAdd: ['NET_ADMIN', 'SYS_MODULE'],
      Sysctls: { 'net.ipv4.conf.all.src_valid_mark': '1' },
      RestartPolicy: { Name: 'unless-stopped' },
      NetworkMode: network,
    },
  });
  await container.start();
  log('egress_created', { name, config: id });
  return name;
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
      const confSha = sha256File(path.join(config.configsDir, file));
      const egressName = await ensureEgress(docker, {
        id,
        file,
        hostConfigs: ctx.hostConfigs,
        network: ctx.network,
        confSha,
      });
      await ensureWorker(docker, {
        id,
        egressName,
        hostData: ctx.hostData,
        token: ctx.token,
        egressSha: confSha,
      });
    } catch (err) {
      log('config_failed', { config: id, error: err.message });
    }
  }
  await prune(docker, keep);
}

async function main() {
  await fsp.mkdir(config.configsDir, { recursive: true });
  await fsp.mkdir(config.dataDir, { recursive: true });
  const token = await ensureInternalToken();

  const docker = new Docker({ socketPath: process.env.DOCKER_SOCKET || '/var/run/docker.sock' });
  try {
    await docker.ping();
  } catch (err) {
    log('docker_unavailable', { error: err.message });
    console.error('xsafe provisioner needs /var/run/docker.sock. Is it mounted?');
    process.exit(1);
  }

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
