import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import Docker from 'dockerode';

import { config } from './env.js';
import { slugify, isConfigId } from './util.js';
import { normaliseConfig, describeChanges, summariseConfig, isFullTunnel } from './wireguard.js';
import { RetryGate } from './backoff.js';
import { chooseDnsServers, describeDns } from './dns.js';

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

/**
 * The id of the image a container would be created from right now. A rebuilt
 * tag keeps its name and changes this id, which is the only way to notice that
 * a running container is older than the code.
 */
async function imageIdOf(docker, image) {
  try {
    const info = await docker.getImage(image).inspect();
    return info?.Id || '';
  } catch (err) {
    if (err.statusCode === 404) return '';
    throw err;
  }
}

/** Docker reports ids with a sha256: prefix in some places and without in others. */
function sameImage(a, b) {
  const norm = (value) => String(value || '').replace(/^sha256:/, '');
  const left = norm(a);
  const right = norm(b);
  if (!left || !right) return true; // unknown on either side: never churn on a guess
  return left === right || left.startsWith(right) || right.startsWith(left);
}

async function imagePresent(docker, image) {
  try {
    await docker.getImage(image).inspect();
    return true;
  } catch (err) {
    if (err.statusCode === 404) return false;
    throw err;
  }
}

/**
 * Pulls an image and reports progress once. Layers are counted by id so the
 * byte total is the image size rather than the sum of every progress event.
 */
function pullImage(docker, image) {
  return new Promise((resolve, reject) => {
    docker.pull(image, (err, stream) => {
      if (err) return reject(err);
      const layerBytes = new Map();
      docker.modem.followProgress(
        stream,
        (progressErr, output) => {
          if (progressErr) return reject(progressErr);
          const bytes = [...layerBytes.values()].reduce((total, size) => total + size, 0);
          resolve({ bytes, layers: layerBytes.size || (output ? output.length : 0) });
        },
        (event) => {
          if (event && event.id && event.progressDetail && event.progressDetail.total) {
            layerBytes.set(event.id, event.progressDetail.total);
          }
        },
      );
    });
  });
}

/**
 * Both images are needed before any container can be created. Pulling is done
 * once per image with its own gate, so a slow pull does not produce a line per
 * retry and a failed pull backs off instead of spinning.
 */
async function ensureImages(docker, ctx) {
  for (const image of [ctx.workerImage, ctx.egressImage]) {
    const key = `image:${image}`;
    if (!ctx.gate.shouldAttempt(key)) return false;
    try {
      if (!(await imagePresent(docker, image))) {
        const started = Date.now();
        log('image_pull_started', { image });
        const result = await pullImage(docker, image);
        log('image_pull_finished', {
          image,
          layers: result.layers,
          megabytes: Math.round(result.bytes / 1024 / 1024),
          seconds: Math.round((Date.now() - started) / 1000),
        });
      }
      ctx.gate.recordSuccess(key);
    } catch (err) {
      const { log: shouldLog, delayMs, failures } = ctx.gate.recordFailure(key, err.message);
      if (shouldLog) {
        log('image_pull_failed', {
          image,
          error: err.message,
          failures,
          retryInSeconds: Math.round(delayMs / 1000),
        });
      }
      return false;
    }
  }
  return true;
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

async function ensureEgress(docker, { id, hostConfigFile, network, confSha, imageId = '' }) {
  const name = `xsafe-egress-${id}`;
  const existing = await findContainer(docker, name);
  if (existing) {
    const imageChanged = !sameImage(existing.ImageID, imageId);
    if (!imageChanged && existing.Labels?.['xsafe.conf-sha'] === confSha) {
      await ensureRunning(docker, name);
      return { name, created: false, reason: '' };
    }
    const reason = imageChanged ? 'image' : 'config';
    log(imageChanged ? 'egress_recreated' : 'egress_reconfigured', {
      name,
      reason,
      was: existing.ImageID || '',
      now: imageId || '',
    });
    await removeContainer(docker, name);
  }

  const container = await docker.createContainer({
    name,
    Image: EGRESS_IMAGE,
    Labels: labels({ 'xsafe.role': 'egress', 'xsafe.config': id, 'xsafe.conf-sha': confSha, 'xsafe.image-id': imageId || '' }),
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
  log('egress_created', { name, config: id, imageId: imageId || undefined });
  return { name, created: true, reason: '' };
}

async function ensureWorker(
  docker,
  { id, egressName, hostData, token, egressSha, image = WORKER_IMAGE, dnsServers = [], imageId = '', egressRecreated = false },
) {
  const name = `xsafe-worker-${id}`;
  const existing = await findContainer(docker, name);
  if (existing) {
    const imageChanged = !sameImage(existing.ImageID, imageId);
    if (!imageChanged && !egressRecreated && existing.Labels?.['xsafe.egress-sha'] === egressSha) {
      await ensureRunning(docker, name);
      return name;
    }
    const reason = imageChanged ? 'image' : egressRecreated ? 'egress' : 'config';
    log(imageChanged || egressRecreated ? 'worker_recreated' : 'worker_reconfigured', {
      name,
      reason,
      was: existing.ImageID || '',
      now: imageId || '',
    });
    await removeContainer(docker, name);
  }

  const container = await docker.createContainer({
    name,
    Image: image,
    Labels: labels({
      'xsafe.role': 'worker',
      'xsafe.config': id,
      'xsafe.egress-sha': egressSha,
      'xsafe.image-id': imageId || '',
    }),
    Env: [
      'XSAFE_ROLE=worker',
      `XSAFE_CONFIG=${id}`,
      `PORT=${WORKER_PORT}`,
      'XSAFE_DATA_DIR=/data',
      'XSAFE_CONFIGS_DIR=/configs',
      `XSAFE_INTERNAL_TOKEN=${token}`,
      `XSAFE_DNS_SERVERS=${(dnsServers || []).join(' ')}`,
    ],
    HostConfig: {
      Binds: [`${hostData}:/data`],
      NetworkMode: `container:${egressName}`,
      RestartPolicy: { Name: 'unless-stopped' },
    },
  });
  await container.start();
  log('worker_created', { name, config: id, imageId: imageId || undefined });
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

  let dns = null;
  try {
    const response = await fetch(`http://xsafe-egress-${id}:${WORKER_PORT}/internal/dns-status`, {
      headers: { 'x-xsafe-internal': token },
      signal: AbortSignal.timeout(5000),
    });
    if (response.ok) dns = await response.json();
  } catch {
    dns = null;
  }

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
    dns: dns ? { servers: dns.servers, dockerEmbedded: dns.dockerEmbedded, summary: dns.summary } : null,
    hostIp,
    changes: describeChanges(changes),
    endpoint: summary.endpoint,
    allowedIps: summary.allowedIps,
    checkedAt: new Date().toISOString(),
  };

  let status;
  if (!result?.ip) {
    status = { ...base, state: 'unknown', error: error || 'the egress check did not answer' };
  } else if (dns && dns.dockerEmbedded) {
    status = {
      ...base,
      state: 'dns-leak',
      ip: result.ip,
      error: 'the worker resolves names through Docker 127.0.0.11, which answers from the host network',
    };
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
  log(status.state === 'ok' ? 'egress_verified' : status.state === 'leak' ? 'egress_leak_detected' : status.state === 'dns-leak' ? 'dns_leak_detected' : 'egress_check_unknown', {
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

  if (files.length && !(await ensureImages(docker, ctx))) {
    // No image, no container: the image gate owns the logging until it clears.
    return;
  }

  // A rebuilt tag keeps its name and changes its id: the only reliable signal
  // that a running container predates the code. Resolved once per pass.
  const workerImageId = await imageIdOf(docker, ctx.workerImage).catch(() => '');
  const egressImageId = await imageIdOf(docker, ctx.egressImage).catch(() => '');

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
    if (!ctx.gate.shouldAttempt(id)) continue;

    try {
      const raw = fs.readFileSync(path.join(config.configsDir, file), 'utf8');
      const rawSha = crypto.createHash('sha256').update(raw).digest('hex').slice(0, 16);
      const cached = ctx.normalised.get(id);
      let confSha;

      if (!cached || cached.rawSha !== rawSha) {
        // Normalise on change, not on every attempt: Proton configs that pin a
        // routing table silently egress from the host otherwise (SPEC §6.1).
        const { text: normalised, changes } = normaliseConfig(raw);
        const summary = summariseConfig(normalised);
        const wgDir = path.join(config.dataDir, 'wg');
        await fsp.mkdir(wgDir, { recursive: true });
        await fsp.writeFile(path.join(wgDir, `${id}.conf`), normalised, { mode: 0o600 });
        confSha = crypto.createHash('sha256').update(normalised).digest('hex').slice(0, 16);
        const dnsServers = chooseDnsServers({ confText: normalised, envValue: process.env.XSAFE_DNS_SERVERS });
        ctx.normalised.set(id, { rawSha, confSha, summary, changes, dnsServers });
        log('dns_configured', { config: id, servers: dnsServers, summary: describeDns(dnsServers) });

        if (changes.length) {
          log('config_normalised', { config: id, changes: describeChanges(changes), removedLines: changes.length });
        }
        if (!isFullTunnel(summary)) {
          log('config_not_full_tunnel', { config: id, allowedIps: summary.allowedIps });
        }
      } else {
        confSha = cached.confSha;
      }

      const { summary, changes } = ctx.normalised.get(id);

      const egress = await ensureEgress(docker, {
        id,
        hostConfigFile: `${ctx.hostData}/wg/${id}.conf`,
        network: ctx.network,
        confSha,
        imageId: egressImageId,
      });
      const dnsServers = ctx.normalised.get(id).dnsServers;
      await ensureWorker(docker, {
        id,
        egressName: egress.name,
        hostData: ctx.hostData,
        token: ctx.token,
        egressSha: confSha,
        image: ctx.workerImage,
        dnsServers,
        imageId: workerImageId,
        // The worker shares the egress container's namespace, so a recreated
        // egress leaves it attached to nothing.
        egressRecreated: egress.created,
      });
      await verifyEgress({ id, token: ctx.token, confSha, changes, summary });
      ctx.gate.recordSuccess(id);
    } catch (err) {
      const { log: shouldLog, delayMs, failures } = ctx.gate.recordFailure(id, err.message);
      if (shouldLog) {
        log('config_failed', {
          config: id,
          error: err.message,
          failures,
          retryInSeconds: Math.round(delayMs / 1000),
        });
      }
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

  const gate = new RetryGate();
  const normalised = new Map();
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      await reconcile(docker, {
        hostConfigs: paths.configs,
        hostData: paths.data,
        network: NETWORK,
        token,
        gate,
        normalised,
        workerImage: WORKER_IMAGE,
        egressImage: EGRESS_IMAGE,
      });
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

export { reconcile, ensureEgress, ensureWorker, sha256File, sameImage, imageIdOf };
