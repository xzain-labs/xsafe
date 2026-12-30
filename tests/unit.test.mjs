import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import { execFileSync } from 'node:child_process';

function findCaddy() {
  for (const bin of [process.env.CADDY_BIN, 'caddy'].filter(Boolean)) {
    try {
      execFileSync(bin, ['version'], { stdio: 'pipe' });
      return bin;
    } catch {
      /* try the next candidate */
    }
  }
  return '';
}
const caddyBin = findCaddy();
const rootDir = path.join(import.meta.dirname, '..');
import path from 'node:path';

import {
  newSessionHash,
  isSessionHash,
  isConfigId,
  slugify,
  safeEqual,
  normaliseTarget,
  hostOf,
  ensureAdminToken,
} from '../src/util.js';
import { SessionStore } from '../src/store.js';
import { listConfigs } from '../src/router.js';
import { CookieJar, domainMatches, pathMatches } from '../src/cookies.js';
import { backoffMs, RetryGate } from '../src/backoff.js';
import { chooseDnsServers, parseDnsFromConf, renderResolvConf, hasDockerResolver, readResolvServers } from '../src/dns.js';
import { parseBlocklist, buildMatchers, isBlocked, Blocklist, STARTER_BLOCKLIST } from '../src/blocklist.js';
import { destinationRules } from '../src/wisp.js';
import { ensureWorker, ensureEgress, sameImage } from '../src/provisioner.js';
import { rulesFor, summary, blockedRequest, DOMAIN_RULES, COSMETIC_RULES } from '../src/rules.js';
import { serviceWorkerScript } from '../src/uv.js';
import { normaliseConfig, summariseConfig, isFullTunnel, describeChanges } from '../src/wireguard.js';

const PROTON_CONF = `[Interface]
PostUp = ip rule add to 1.1.1.1 lookup main prio 4998
PostUp = ip rule add to 1.0.0.1 lookup main prio 4998
PostDown = ip rule del to 1.1.1.1 lookup main prio 4998
PostDown = ip rule del to 1.0.0.1 lookup main prio 4998
MTU = 1280
Table = 51820
PrivateKey = REDACTEDPRIVATEKEY=
Address = 10.2.0.2/32, 2a07:b944::2:2/128
[Peer]
PublicKey = REDACTEDPUBLICKEY=
AllowedIPs = 0.0.0.0/0, ::/0
Endpoint = 185.236.200.242:51820
PersistentKeepalive = 25
`;
import { uvConfigScript } from '../src/uv.js';

function tmpDir(name) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `xsafe-${name}-`));
}

test('session hashes are 128-bit, lowercase base32 and unique', () => {
  const seen = new Set();
  for (let i = 0; i < 500; i += 1) {
    const hash = newSessionHash();
    assert.match(hash, /^[a-z2-7]{26}$/);
    assert.equal(isSessionHash(hash), true);
    seen.add(hash);
  }
  assert.equal(seen.size, 500);
});

test('session hash validation rejects junk', () => {
  for (const bad of ['', 'abc', 'has space', '../etc', 'ABC12345678', 'a'.repeat(65), null, undefined]) {
    assert.equal(isSessionHash(bad), false, `expected ${String(bad)} to be rejected`);
  }
  assert.equal(isSessionHash('a'.repeat(20)), true);
});

test('config ids come from file names and stay routable', () => {
  assert.equal(slugify('us-21.conf'), 'us-21');
  assert.equal(slugify('DE Frankfurt.conf'), 'de-frankfurt');
  assert.equal(slugify('  weird__name.conf '), 'weird-name');
  assert.equal(isConfigId('us-21'), true);
  assert.equal(isConfigId('US 21'), false);
  assert.equal(isConfigId('-bad'), false);
});

test('address bar input becomes a target URL', () => {
  assert.equal(normaliseTarget('example.com'), 'https://example.com');
  assert.equal(normaliseTarget('https://example.com/a?b=1'), 'https://example.com/a?b=1');
  assert.equal(normaliseTarget('localhost:3000'), 'http://localhost:3000');
  assert.equal(normaliseTarget('instinct proxy'), 'https://duckduckgo.com/?q=instinct%20proxy');
  assert.equal(normaliseTarget('   '), '');
  assert.equal(hostOf('https://duckduckgo.com/?q=1'), 'duckduckgo.com');
});

test('constant time compare only accepts identical non-empty values', () => {
  assert.equal(safeEqual('abc', 'abc'), true);
  assert.equal(safeEqual('abc', 'abd'), false);
  assert.equal(safeEqual('', ''), false);
  assert.equal(safeEqual('abc', 'abcd'), false);
});

test('per-session ultraviolet config carries config and session', () => {
  const script = uvConfigScript({ base: '/us-21', session: 'a'.repeat(26) });
  assert.match(script, /prefix: "\/us-21\/a{26}\/service\/"/);
  assert.match(script, /handler: "\/us-21\/a{26}\/uv\/uv.handler.js"/);
  assert.match(script, /sw: "\/us-21\/a{26}\/uv\/uv.sw.js"/);
});

test('config discovery reads the configs directory and its metadata', async () => {
  const dir = tmpDir('configs');
  await fsp.writeFile(path.join(dir, 'us-21.conf'), '[Interface]\nPrivateKey = redacted\n');
  await fsp.writeFile(path.join(dir, 'de-1.conf'), '[Interface]\nPrivateKey = redacted\n');
  await fsp.writeFile(path.join(dir, 'de-1.json'), JSON.stringify({ label: 'Frankfurt', expectIp: '1.2.3.4', expectCountry: 'DE' }));
  await fsp.writeFile(path.join(dir, 'notes.txt'), 'ignore me');

  const configs = listConfigs(dir);
  assert.deepEqual(configs.map((c) => c.id), ['de-1', 'us-21']);
  assert.equal(configs[0].label, 'Frankfurt');
  assert.equal(configs[0].expectCountry, 'DE');
  assert.equal(configs[1].label, 'us-21');
});

test('session store persists, reloads and enforces lifecycle', async () => {
  const dir = tmpDir('store');
  const store = await new SessionStore({ dir, config: 'us-21' }).load();

  const session = store.create({ label: 'work' });
  assert.match(session.hash, /^[a-z2-7]{26}$/);
  assert.equal(store.active(session.hash).label, 'work');

  store.touch(session.hash, { host: 'example.com' });
  store.addHistory(session.hash, { url: 'https://example.com/a?b=1' });
  store.recordConnection(session.hash);
  store.recordBytes(session.hash, { bytesUp: 100, bytesDown: 900 });

  const summary = store.summary().find((s) => s.hash === session.hash);
  assert.equal(summary.stats.requests, 1);
  assert.equal(summary.stats.connects, 1);
  assert.equal(summary.stats.bytesDown, 900);
  assert.equal(summary.topHosts[0].host, 'example.com');

  await store.flush();
  const file = path.join(dir, 'sessions-us-21.json');
  assert.ok(fs.existsSync(file));
  assert.equal((fs.statSync(file).mode & 0o777).toString(8), '600');

  const reloaded = await new SessionStore({ dir, config: 'us-21' }).load();
  const again = reloaded.get(session.hash);
  assert.equal(again.stats.bytesUp, 100);
  assert.equal(again.history[0].host, 'example.com');
  assert.equal(again.history[0].path, '/a?b=1');

  reloaded.revoke(session.hash);
  assert.equal(reloaded.active(session.hash), null);
  assert.equal(reloaded.get(session.hash).revoked, true);

  assert.equal(reloaded.remove(session.hash), true);
  assert.equal(reloaded.get(session.hash), null);
  await reloaded.close();
});

test('history is bounded so one noisy session cannot grow forever', async () => {
  const dir = tmpDir('history');
  const store = await new SessionStore({ dir, config: 'us-21' }).load();
  const session = store.create({});
  for (let i = 0; i < 620; i += 1) {
    store.addHistory(session.hash, { url: `https://example.com/${i}` });
  }
  assert.equal(store.get(session.hash).history.length, 500);
  await store.close();
});

test('cookie jar follows domain, path and secure rules', () => {
  assert.equal(domainMatches('www.example.com', '.example.com'), true);
  assert.equal(domainMatches('example.com', 'example.com'), true);
  assert.equal(domainMatches('badexample.com', 'example.com'), false);
  assert.equal(pathMatches('/a/b', '/a'), true);
  assert.equal(pathMatches('/ab', '/a'), false);

  const jar = CookieJar.from([]);
  jar.set({ name: 'a', value: '1', domain: 'example.com', path: '/' });
  jar.set({ name: 'b', value: '2', domain: 'example.com', path: '/admin' });
  jar.set({ name: 'c', value: '3', domain: 'example.com', path: '/', secure: true });

  assert.deepEqual(jar.matching('https://example.com/').map((c) => c.name).sort(), ['a', 'c']);
  assert.deepEqual(jar.matching('http://example.com/').map((c) => c.name), ['a']);
  assert.deepEqual(jar.matching('https://example.com/admin/x').map((c) => c.name).sort(), ['a', 'b', 'c']);
  assert.equal(jar.header('http://example.com/'), 'a=1');
});

test('set-cookie headers land in the jar and replay as a Cookie header', () => {
  const jar = CookieJar.from([]);
  jar.addSetCookie(['sid=abc123; Path=/; HttpOnly; SameSite=Lax', 'theme=dark; Path=/; Max-Age=3600'], 'https://example.com/login');
  assert.equal(jar.size, 2);
  assert.equal(jar.header('https://example.com/'), 'sid=abc123; theme=dark');
  assert.equal(jar.toJSON().find((c) => c.name === 'sid').httpOnly, true);
});

test('expired cookies are pruned and replaced by name', () => {
  const jar = CookieJar.from([]);
  jar.set({ name: 'sid', value: 'old', domain: 'example.com', path: '/' });
  jar.set({ name: 'sid', value: 'new', domain: 'example.com', path: '/' });
  assert.equal(jar.size, 1);
  assert.equal(jar.header('https://example.com/'), 'sid=new');

  jar.set({ name: 'gone', value: 'x', domain: 'example.com', path: '/', expires: '2000-01-01T00:00:00.000Z' });
  assert.equal(jar.matching('https://example.com/').some((c) => c.name === 'gone'), false);
});

test('a Proton config with Table = 51820 is normalised so routes land in main', () => {
  const { text, changes } = normaliseConfig(PROTON_CONF);
  assert.equal(/^\s*Table\s*=/im.test(text), false, 'Table must be gone');
  assert.equal(/ip\s+rule/.test(text), false, 'ip rule hooks must be gone');
  assert.equal(/lookup main/.test(text), false, 'nothing may route around the tunnel');
  assert.match(text, /AllowedIPs = 0\.0\.0\.0\/0, ::\/0/);
  assert.match(text, /MTU = 1280/);
  assert.match(text, /Address = 10\.2\.0\.2\/32/);
  assert.match(text, /Endpoint = 185\.236\.200\.242:51820/);
  assert.match(text, /PersistentKeepalive = 25/);

  // One routing table decision: main, via the tunnel, for all traffic.
  const summary = summariseConfig(text);
  assert.equal(summary.table, '');
  assert.equal(isFullTunnel(summary), true);
  assert.equal(summary.endpoint, '185.236.200.242:51820');
  assert.match(describeChanges(changes), /custom routing table removed/);
  assert.match(describeChanges(changes), /route around the tunnel/);
});

test('normalisation is idempotent and leaves clean configs alone', () => {
  const clean = `[Interface]\nPrivateKey = k=\nAddress = 10.0.0.2/32\n[Peer]\nPublicKey = p=\nAllowedIPs = 0.0.0.0/0\nEndpoint = 1.2.3.4:51820\n`;
  const once = normaliseConfig(clean);
  assert.equal(once.text, clean);
  assert.deepEqual(once.changes, []);

  const twice = normaliseConfig(normaliseConfig(PROTON_CONF).text);
  assert.deepEqual(twice.changes, []);
  assert.equal(twice.text, normaliseConfig(PROTON_CONF).text);
});

test('a split-tunnel config is not mistaken for a full tunnel', () => {
  const split = `[Interface]\nPrivateKey = k=\nAddress = 10.0.0.2/32\n[Peer]\nPublicKey = p=\nAllowedIPs = 10.0.0.0/24\nEndpoint = 1.2.3.4:51820\n`;
  assert.equal(isFullTunnel(summariseConfig(split)), false);
  assert.equal(isFullTunnel(summariseConfig(normaliseConfig(PROTON_CONF).text)), true);
});

test('the container entrypoint is valid sh, fixes /data and drops privileges', () => {
  const scriptPath = path.join(import.meta.dirname, '..', 'deploy', 'entrypoint.sh');
  execFileSync('sh', ['-n', scriptPath]);
  const script = fs.readFileSync(scriptPath, 'utf8');

  assert.match(script, /exec gosu "\$APP_USER" "\$@"/);
  assert.match(script, /chown -R "\$APP_USER:\$APP_GROUP" "\$DATA_DIR"/);
  assert.match(script, /chmod 755 "\$DATA_DIR"/);
  assert.match(script, /\.internal-token/);
  assert.match(script, /chmod 600/);

  // /configs is a read-only mount: touching it aborts startup and loops.
  assert.doesNotMatch(script, /(chmod|chown|mkdir)[^\n]*\/configs/);
  assert.match(script, /Read-only|read-only/);

  const dockerfile = fs.readFileSync(path.join(import.meta.dirname, '..', 'Dockerfile'), 'utf8');
  // Through /bin/sh, so the script's mode can never block container startup.
  assert.match(dockerfile, /ENTRYPOINT \["\/bin\/sh", "\/usr\/local\/bin\/xsafe-entrypoint"\]/);
  assert.match(dockerfile, /COPY deploy\/entrypoint\.sh \/usr\/local\/bin\/xsafe-entrypoint/);
  assert.match(dockerfile, /gosu/);
  // Privileges are dropped by the entrypoint, so there is no USER directive
  // that would skip the volume fixup.
  assert.doesNotMatch(dockerfile, /^USER /m);
});

test('only plain HTTP is published by default; HTTPS is opt-in', () => {
  const root = path.join(import.meta.dirname, '..');
  const compose = fs.readFileSync(path.join(root, 'docker-compose.yml'), 'utf8');
  assert.match(compose, /\$\{XSAFE_BIND_IP:-0\.0\.0\.0\}:\$\{XSAFE_HTTP_PORT:-80\}:80/);
  assert.doesNotMatch(compose, /:443/);

  const tls = fs.readFileSync(path.join(root, 'deploy', 'tls.yml'), 'utf8');
  assert.match(tls, /XSAFE_HTTPS_PORT:-443\}:443/);
  assert.match(tls, /XSAFE_BIND_IP/);
});

test('the provisioner never writes the read-only configs directory', () => {
  const source = fs.readFileSync(path.join(import.meta.dirname, '..', 'src', 'provisioner.js'), 'utf8');
  assert.doesNotMatch(source, /mkdir\(config\.configsDir/);
  assert.match(source, /configs_unreadable/);
});

test('the entrypoint starts the app when its data dir is writable', () => {
  const scriptPath = path.join(import.meta.dirname, '..', 'deploy', 'entrypoint.sh');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xsafe-entry-'));
  const out = execFileSync('sh', [scriptPath, 'echo', 'started'], {
    env: { ...process.env, XSAFE_DATA_DIR: dir },
    encoding: 'utf8',
  }).trim();
  assert.equal(out, 'started');
});

test('the entrypoint refuses an unwritable data dir with one clear line', () => {
  const scriptPath = path.join(import.meta.dirname, '..', 'deploy', 'entrypoint.sh');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xsafe-entry-ro-'));
  fs.chmodSync(dir, 0o500);
  try {
    let failed = null;
    try {
      execFileSync('sh', [scriptPath, 'echo', 'should-not-run'], {
        env: { ...process.env, XSAFE_DATA_DIR: dir },
        encoding: 'utf8',
        stdio: 'pipe',
      });
    } catch (err) {
      failed = err;
    }
    assert.ok(failed, 'expected the entrypoint to exit non-zero');
    assert.equal(failed.status, 1);
    assert.match(String(failed.stderr), /not writable by uid/);
    assert.doesNotMatch(String(failed.stdout), /should-not-run/);
  } finally {
    fs.chmodSync(dir, 0o700);
  }
});

test('the default edge config is a valid Caddy config with no domain set', {
  skip: caddyBin ? false : 'no caddy binary (set CADDY_BIN to enable this check)',
}, () => {
  execFileSync(caddyBin, ['validate', '--config', path.join(rootDir, 'deploy', 'Caddyfile'), '--adapter', 'caddyfile'], {
    env: { ...process.env, XSAFE_DOMAIN: '' },
    stdio: 'pipe',
  });
});

test('the TLS edge config is a valid Caddy config with a domain set', {
  skip: caddyBin ? false : 'no caddy binary (set CADDY_BIN to enable this check)',
}, () => {
  execFileSync(caddyBin, ['validate', '--config', path.join(rootDir, 'deploy', 'Caddyfile.tls'), '--adapter', 'caddyfile'], {
    env: { ...process.env, XSAFE_DOMAIN: 'xsafe.example.com' },
    stdio: 'pipe',
  });
});

test('site directives stay inside the site block, and the address is literal', () => {
  const httpRaw = fs.readFileSync(path.join(rootDir, 'deploy', 'Caddyfile'), 'utf8');
  // Comments explain the trap by name; only real config lines are checked.
  const http = httpRaw
    .split('\n')
    .filter((line) => !line.trim().startsWith('#'))
    .join('\n');
  const firstCodeLine = http
    .split('\n')
    .map((line) => line.trim())
    .find(Boolean);
  assert.equal(firstCodeLine, ':80 {');
  assert.match(http, /:80 \{\n\tencode zstd gzip/);
  // The trap that broke the edge on a real box: an env-driven address with a
  // default is empty-but-set under docker compose, which collapses the site
  // block and makes Caddy read the next line as a global option.
  assert.doesNotMatch(http, /\{\$[A-Z_]+:[^}]*\}/);

  const tls = fs.readFileSync(path.join(rootDir, 'deploy', 'Caddyfile.tls'), 'utf8');
  assert.match(tls, /^\{\$XSAFE_DOMAIN\} \{$/m);
});

test('the edge picks its Caddyfile from the environment', () => {
  const compose = fs.readFileSync(path.join(rootDir, 'docker-compose.yml'), 'utf8');
  assert.match(compose, /XSAFE_CADDYFILE:-Caddyfile/);
  assert.match(compose, /\.\/deploy:\/etc\/caddy:ro/);

  const tls = fs.readFileSync(path.join(rootDir, 'deploy', 'tls.yml'), 'utf8');
  assert.match(tls, /XSAFE_CADDYFILE: Caddyfile\.tls/);
});

test('an admin token is generated once, stored 0600 and reused', () => {
  const dir = tmpDir('admin');
  const first = ensureAdminToken({ dataDir: dir });
  assert.equal(first.generated, true);
  assert.match(first.token, /^[a-f0-9]{32}$/);
  assert.equal(fs.statSync(first.file).mode & 0o777, 0o600);
  assert.equal(fs.readFileSync(first.file, 'utf8').trim(), first.token);

  const second = ensureAdminToken({ dataDir: dir });
  assert.equal(second.generated, false);
  assert.equal(second.token, first.token);

  const configured = ensureAdminToken({ dataDir: dir, token: 'from-env' });
  assert.equal(configured.token, 'from-env');
  assert.equal(configured.generated, false);
});

test('the supported start path always rebuilds, and the entrypoint comes from the repo', () => {
  const scriptPath = path.join(rootDir, 'scripts', 'up.sh');
  execFileSync('sh', ['-n', scriptPath]);
  const script = fs.readFileSync(scriptPath, 'utf8');
  assert.match(script, /docker compose up -d --build/);
  assert.match(script, /XSAFE_GIT_SHA/);

  const readme = fs.readFileSync(path.join(rootDir, 'README.md'), 'utf8');
  assert.match(readme, /\.\/scripts\/up\.sh/);

  const compose = fs.readFileSync(path.join(rootDir, 'docker-compose.yml'), 'utf8');
  assert.match(compose, /XSAFE_GIT_SHA/);
  // The entrypoint is baked into the image, never mounted from the host: a
  // clone without the exec bit must not be able to break container startup.
  assert.doesNotMatch(compose, /entrypoint\.sh:\/usr\/local\/bin\/xsafe-entrypoint/);
});

test('up.sh resolves the docker socket group and fails loudly without a socket', () => {
  const scriptPath = path.join(rootDir, 'scripts', 'up.sh');
  execFileSync('sh', ['-n', scriptPath]);
  const script = fs.readFileSync(scriptPath, 'utf8');

  assert.match(script, /stat -c %g "\$SOCKET"/);
  assert.match(script, /getent group docker/);
  assert.match(script, /export XSAFE_DOCKER_GID/);
  assert.match(script, /no Docker socket at/);
  assert.match(script, /exit 1/);
  assert.match(script, /XSAFE_DOCKER_GID=/); // persisted into .env for later compose calls

  if (!fs.existsSync('/var/run/docker.sock')) {
    let failure = null;
    try {
      execFileSync('sh', [scriptPath], { cwd: rootDir, stdio: 'pipe', encoding: 'utf8' });
    } catch (err) {
      failure = err;
    }
    assert.ok(failure, 'expected up.sh to fail without a docker socket');
    assert.match(String(failure.stderr), /no Docker socket at/);
  }
});

test('only the provisioner gets the docker group, and it is required', () => {
  const compose = fs.readFileSync(path.join(rootDir, 'docker-compose.yml'), 'utf8');
  const provisionerBlock = compose.slice(compose.indexOf('\n  provisioner:'), compose.indexOf('\nnetworks:'));
  assert.match(provisionerBlock, /group_add:/);
  assert.match(provisionerBlock, /\$\{XSAFE_DOCKER_GID:\?/);

  const edgeBlock = compose.slice(compose.indexOf('\n  edge:'), compose.indexOf('\n  router:'));
  const routerBlock = compose.slice(compose.indexOf('\n  router:'), compose.indexOf('\n  provisioner:'));
  assert.doesNotMatch(edgeBlock, /group_add/);
  assert.doesNotMatch(routerBlock, /group_add/);
});

test('the provisioner tells socket-missing apart from socket-denied and never crash-loops', () => {
  const source = fs.readFileSync(path.join(rootDir, 'src', 'provisioner.js'), 'utf8');
  assert.match(source, /docker_socket_missing/);
  assert.match(source, /docker_socket_denied/);
  assert.match(source, /ENOENT/);
  assert.match(source, /EACCES/);
  assert.match(source, /XSAFE_DOCKER_GID/);
  // No exit on the socket path: it retries, so `compose ps` stays readable.
  const socketFn = source.slice(source.indexOf('async function waitForDocker'), source.indexOf('async function prune'));
  assert.doesNotMatch(socketFn, /process\.exit/);
});

test('the entrypoint turns the docker gid into a real group membership', () => {
  const script = fs.readFileSync(path.join(rootDir, 'deploy', 'entrypoint.sh'), 'utf8');
  assert.match(script, /XSAFE_DOCKER_GID/);
  assert.match(script, /groupadd -g "\$XSAFE_DOCKER_GID"/);
  assert.match(script, /usermod -aG/);
});

test('scripts the docs tell you to run carry the exec bit in git, not just on disk', (t) => {
  let listing;
  try {
    listing = execFileSync('git', ['ls-files', '-s', 'scripts', 'deploy'], { cwd: rootDir, encoding: 'utf8' });
  } catch {
    return t.skip('not a git checkout');
  }
  const modes = {};
  for (const line of listing.trim().split('\n')) {
    const [meta, , , file] = line.split(/\s+/);
    modes[file] = meta;
  }
  assert.equal(modes['scripts/up.sh'], '100755', 'scripts/up.sh must be executable in git');
  assert.equal(modes['deploy/entrypoint.sh'], '100755', 'deploy/entrypoint.sh must be executable in git');

  // Every tracked shell script must be executable; a fresh clone only keeps
  // what git records, so this is the mode that matters.
  for (const [file, mode] of Object.entries(modes)) {
    if (file.endsWith('.sh')) assert.equal(mode, '100755', `${file} is tracked without the exec bit`);
  }

  const readme = fs.readFileSync(path.join(rootDir, 'README.md'), 'utf8');
  assert.match(readme, /\.\/scripts\/up\.sh/, 'README must call the script the way it is runnable');
});

test('up.sh says which commit it is building, and warns about a stale or dirty clone', () => {
  const script = fs.readFileSync(path.join(rootDir, 'scripts', 'up.sh'), 'utf8');
  assert.match(script, /building from \$\(git rev-parse --short HEAD/);
  assert.match(script, /uncommitted changes/);
  assert.match(script, /behind its upstream/);
  assert.match(script, /git rev-list --count HEAD\.\.@\{u\}/);
});

test('the entrypoint gives the token files to the app user and keeps /data traversable', () => {
  const script = fs.readFileSync(path.join(rootDir, 'deploy', 'entrypoint.sh'), 'utf8');
  // Both tokens, not just the internal one: the dashboard token is created by
  // the router, and a root-owned file there breaks the documented read path.
  assert.match(script, /for token_file in \.internal-token \.admin-token/);
  assert.match(script, /chown "\$APP_USER:\$APP_GROUP" "\$DATA_DIR\/\$token_file"/);
  assert.match(script, /chmod 600 "\$DATA_DIR\/\$token_file"/);
  // Traversable directory, private files.
  assert.match(script, /chmod 755 "\$DATA_DIR"/);
  assert.match(script, /chmod 700 "\$DATA_DIR\/wg"/);
  // wg/ is created here and written by the provisioner as the app user.
  assert.match(script, /chown "\$APP_USER:\$APP_GROUP" "\$DATA_DIR" "\$DATA_DIR\/wg"/);
});

test('the token hint uses the exec form, which does not depend on the host uid', () => {
  const up = fs.readFileSync(path.join(rootDir, 'scripts', 'up.sh'), 'utf8');
  assert.match(up, /docker compose exec router cat \/data\/\.admin-token/);
  assert.doesNotMatch(up, /cat data\/\.admin-token/);

  const readme = fs.readFileSync(path.join(rootDir, 'README.md'), 'utf8');
  assert.match(readme, /docker compose exec router cat \/data\/\.admin-token/);
});

test('the transport is the maintained wisp-js server, with destination limits', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8'));
  assert.equal(pkg.dependencies['wisp-server-node'], undefined, 'wisp-server-node is deprecated by its authors');
  assert.ok(pkg.dependencies['@mercuryworkshop/wisp-js'], 'wisp-js must be a dependency');

  const source = fs.readFileSync(path.join(rootDir, 'src', 'wisp.js'), 'utf8');
  assert.match(source, /from '@mercuryworkshop\/wisp-js\/server'/);
  assert.match(source, /wisp\.options\.port_whitelist/);
  assert.match(source, /wisp\.options\.hostname_blacklist/);
  // Private ranges and the metadata address must be blocked by default.
  assert.match(source, /169\\\.254/);
  assert.match(source, /192\\\.168/);
  assert.match(source, /127\\\./);
  assert.match(source, /XSAFE_WISP_ALLOW_PRIVATE/);
});

test('the router logs which admin token source is in force', () => {
  const source = fs.readFileSync(path.join(rootDir, 'src', 'router.js'), 'utf8');
  assert.match(source, /admin_token_source/);
  assert.match(source, /source: admin\.source/);
});

test('a provisioner with a socket and no gid says so instead of continuing quietly', async () => {
  const net = await import('node:net');
  const { spawnSync } = await import('node:child_process');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xsafe-sock-'));
  const sockPath = path.join(dir, 'docker.sock');
  const server = net.createServer();
  await new Promise((resolve) => server.listen(sockPath, resolve));
  try {
    const scriptPath = path.join(rootDir, 'deploy', 'entrypoint.sh');
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xsafe-sock-data-'));
    const result = spawnSync('sh', [scriptPath, 'echo', 'started'], {
      env: {
        ...process.env,
        XSAFE_ROLE: 'provisioner',
        XSAFE_DOCKER_GID: '',
        XSAFE_DOCKER_SOCKET: sockPath,
        XSAFE_DATA_DIR: dataDir,
      },
      encoding: 'utf8',
    });
    assert.equal(result.status, 0, 'it warns and continues, it does not exit');
    assert.match(result.stderr, /XSAFE_DOCKER_GID is not set inside this container/);
    assert.equal(result.stdout.trim(), 'started');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('compose passes the docker gid into the provisioner environment, not just group_add', () => {
  const compose = fs.readFileSync(path.join(rootDir, 'docker-compose.yml'), 'utf8');
  const provisionerBlock = compose.slice(compose.indexOf('\n  provisioner:'), compose.indexOf('\nnetworks:'));
  assert.match(provisionerBlock, /group_add:/);
  // The assertion that would have caught the real bug: host-side interpolation
  // does not put the variable in the container's environment.
  assert.match(provisionerBlock, /environment:[\s\S]*XSAFE_DOCKER_GID:/);
});

test('the entrypoint never passes an explicit group to gosu', () => {
  const script = fs.readFileSync(path.join(rootDir, 'deploy', 'entrypoint.sh'), 'utf8');
  // `gosu user:group` wipes supplementary groups, which is how the docker
  // group membership was lost on a real box while every file looked correct.
  assert.match(script, /exec gosu "\$APP_USER" "\$@"/);
  assert.doesNotMatch(script, /gosu "\$APP_USER:\$APP_GROUP"/);
  // And it checks /etc/group actually lists the membership it relies on.
  assert.match(script, /id -G "\$APP_USER"/);
});

test('process groups: the exec\'d process carries the configured supplementary gid', {
  skip:
    process.getuid && process.getuid() === 0
      ? false
      : 'needs root to exercise the privilege-drop path (run the suite as root to enable)',
}, async () => {
  const { spawnSync } = await import('node:child_process');
  const { execFileSync: exec } = await import('node:child_process');
  // A group that exists and that the app user is a member of.
  const groups = exec('id', ['-G', process.env.XSAFE_RUN_AS || 'node'], { encoding: 'utf8' }).trim().split(/\s+/);
  const gid = groups[groups.length - 1];
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xsafe-groups-'));
  const result = spawnSync(
    'sh',
    [path.join(rootDir, 'deploy', 'entrypoint.sh'), 'sh', '-c', 'grep ^Groups /proc/self/status'],
    {
      env: { ...process.env, XSAFE_DATA_DIR: dataDir, XSAFE_DOCKER_GID: gid },
      encoding: 'utf8',
    },
  );
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, new RegExp(`\\b${gid}\\b`), `expected gid ${gid} in the process groups`);
});

test('retries back off exponentially and stop repeating the same line', () => {
  assert.equal(backoffMs(0), 0);
  assert.equal(backoffMs(1), 5000);
  assert.equal(backoffMs(2), 10000);
  assert.equal(backoffMs(3), 20000);
  assert.equal(backoffMs(20), 300000); // capped at five minutes

  const gate = new RetryGate({ base: 5000, max: 300000 });
  const key = 'config:us-21';
  const first = gate.recordFailure(key, 'No such image', 1000);
  assert.equal(first.log, true, 'the first failure is always worth a line');
  assert.equal(first.delayMs, 5000);

  // Same message: the next attempt is not allowed yet.
  assert.equal(gate.shouldAttempt(key, 2000), false);
  assert.equal(gate.shouldAttempt(key, 6000), true);

  // Twenty identical failures must not produce twenty lines: only the first,
  // each doubling, and a message change.
  let now = 6000;
  let logged = 0;
  for (let i = 0; i < 20; i += 1) {
    const result = gate.recordFailure(key, 'No such image', now);
    if (result.log) logged += 1;
    now += result.delayMs;
  }
  assert.ok(logged <= 6, `expected a bounded number of log lines, got ${logged}`);

  // A different message is news.
  const changed = gate.recordFailure(key, 'pull access denied', now);
  assert.equal(changed.log, true);
  assert.equal(changed.messageChanged, true);

  gate.recordSuccess(key);
  assert.equal(gate.snapshot(key).failures, 0);
  assert.equal(gate.shouldAttempt(key, 16001), true);
});

test('the provisioner pulls missing images once and gates its retries', () => {
  const source = fs.readFileSync(path.join(rootDir, 'src', 'provisioner.js'), 'utf8');
  assert.match(source, /docker\.pull\(/, 'a missing image must be pulled, not just reported');
  assert.match(source, /image_pull_started/);
  assert.match(source, /image_pull_finished/);
  assert.match(source, /image_pull_failed/);
  assert.match(source, /await ensureImages\(docker, ctx\)/, 'images are ensured before containers are created');
  // Failures go through the gate, so a broken config cannot flood the log.
  assert.match(source, /ctx\.gate\.recordFailure\(id, err\.message\)/);
  assert.match(source, /if \(shouldLog\)/);
  // Normalisation is cached per file hash rather than rewritten every tick.
  assert.match(source, /cached\.rawSha !== rawSha/);
});

test('worker DNS never includes Docker embedded resolver, and prefers the conf', () => {
  assert.deepEqual(parseDnsFromConf('[Interface]\nDNS = 10.2.0.1, 10.2.0.2\n'), ['10.2.0.1', '10.2.0.2']);
  assert.deepEqual(parseDnsFromConf('[Interface]\nAddress = 10.2.0.2/32\n'), []);

  // env wins over the config, config wins over the defaults
  assert.deepEqual(chooseDnsServers({ confText: 'DNS = 10.2.0.1', envValue: '9.9.9.9' }), ['9.9.9.9']);
  assert.deepEqual(chooseDnsServers({ confText: 'DNS = 10.2.0.1', envValue: '' }), ['10.2.0.1']);
  assert.deepEqual(chooseDnsServers({}), ['1.1.1.1', '9.9.9.9', '8.8.8.8']);

  const rendered = renderResolvConf(['127.0.0.11', '1.1.1.1']);
  assert.match(rendered, /nameserver 1\.1\.1\.1/);
  assert.doesNotMatch(rendered, /127\.0\.0\.11/, 'the Docker resolver must never be written');

  assert.equal(hasDockerResolver(['127.0.0.11']), true);
  assert.equal(hasDockerResolver(['1.1.1.1']), false);
});

test('the entrypoint rewrites the resolver list for workers only', () => {
  const scriptPath = path.join(rootDir, 'deploy', 'entrypoint.sh');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xsafe-dns-'));
  const resolv = path.join(dir, 'resolv.conf');
  fs.writeFileSync(resolv, 'nameserver 127.0.0.11\n');

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xsafe-dns-data-'));
  execFileSync('sh', [scriptPath, 'true'], {
    env: {
      ...process.env,
      XSAFE_ROLE: 'worker',
      XSAFE_DNS_SERVERS: '9.9.9.9 1.1.1.1',
      XSAFE_RESOLV_CONF: resolv,
      XSAFE_DATA_DIR: dataDir,
      XSAFE_DOCKER_GID: '',
    },
    stdio: 'pipe',
  });
  const written = fs.readFileSync(resolv, 'utf8');
  assert.match(written, /nameserver 9\.9\.9\.9/);
  assert.match(written, /nameserver 1\.1\.1\.1/);
  assert.doesNotMatch(written, /127\.0\.0\.11/);

  // The router (direct egress) must keep the host's resolvers.
  const resolv2 = path.join(dir, 'resolv2.conf');
  fs.writeFileSync(resolv2, 'nameserver 127.0.0.11\n');
  execFileSync('sh', [scriptPath, 'true'], {
    env: { ...process.env, XSAFE_ROLE: 'router', XSAFE_DNS_SERVERS: '9.9.9.9', XSAFE_RESOLV_CONF: resolv2, XSAFE_DATA_DIR: dataDir },
    stdio: 'pipe',
  });
  assert.match(fs.readFileSync(resolv2, 'utf8'), /127\.0\.0\.11/);
});

test('the destination blocklist parses hosts files and matches only real subdomains', () => {
  const domains = parseBlocklist(`# comment
doubleclick.net
0.0.0.0 ads.example.com   # hosts format
*.wildcard.test
not-a-domain
`);
  assert.ok(domains.includes('doubleclick.net'));
  assert.ok(domains.includes('ads.example.com'));
  assert.ok(domains.includes('wildcard.test'));
  assert.equal(domains.includes('not-a-domain'), false);

  assert.equal(isBlocked('doubleclick.net', domains), true);
  assert.equal(isBlocked('ads.g.doubleclick.net', domains), true);
  assert.equal(isBlocked('DOUBLECLICK.NET', domains), true);
  // A substring match would block this; an anchored matcher must not.
  assert.equal(isBlocked('doubleclick.net.example.com', domains), false);
  assert.equal(isBlocked('notdoubleclick.net', domains), false);

  const matchers = buildMatchers(['doubleclick.net']);
  assert.equal(matchers[0].test('stats.g.doubleclick.net'), true);
  assert.equal(matchers[0].test('mydoubleclick.net'), false);
});

test('the blocklist file is created once and reloaded when it changes', () => {
  const dir = tmpDir('blocklist');
  const list = new Blocklist({ dataDir: dir });
  assert.ok(list.domains.length > 5, 'a starter list is written on first use');
  assert.ok(list.domains.includes('doubleclick.net'));
  assert.match(STARTER_BLOCKLIST, /doubleclick\.net/);

  const file = list.file;
  fs.writeFileSync(file, 'only-this.example\n');
  const reloaded = list.reload();
  assert.equal(reloaded.changed, true);
  assert.deepEqual(list.domains, ['only-this.example']);
  assert.equal(isBlocked('cdn.only-this.example', list.domains), true);
  assert.equal(isBlocked('doubleclick.net', list.domains), false);
});

test('the rules handed to Wisp refuse a listed host and keep a normal one reachable', () => {
  const dir = tmpDir('rules');
  const list = new Blocklist({ dataDir: dir });
  const rules = destinationRules(list);
  // These are the matchers Wisp tests against on CONNECT, before it dials:
  // node_modules/@mercuryworkshop/wisp-js/src/server/filter.mjs:78 returns
  // close_reasons.HostBlocked when one matches.
  const blocked = (host) => rules.some((rule) => rule.test(host));
  assert.equal(blocked('doubleclick.net'), true);
  assert.equal(blocked('stats.g.doubleclick.net'), true);
  assert.equal(blocked('example.com'), false);
  assert.equal(blocked('doubleclick.net.example.com'), false);
});

/** A docker stub that records what the provisioner asks it to do. */
function fakeDocker(containers = []) {
  const calls = { created: [], removed: [], started: [] };
  const state = containers.map((entry) => ({ ...entry }));
  const find = (name) => state.find((entry) => entry.Names.includes(`/${name}`));
  return {
    calls,
    listContainers: async () => state.map((entry) => ({ ...entry })),
    getContainer: (name) => ({
      inspect: async () => {
        const entry = find(name);
        if (!entry) throw Object.assign(new Error('no such container'), { statusCode: 404 });
        return { State: { Running: entry.Running !== false } };
      },
      start: async () => {
        calls.started.push(name);
        const entry = find(name);
        if (entry) entry.Running = true;
      },
      stop: async () => {},
      remove: async () => {
        calls.removed.push(name);
        const index = state.findIndex((entry) => entry.Names.includes(`/${name}`));
        if (index >= 0) state.splice(index, 1);
      },
    }),
    createContainer: async (spec) => {
      calls.created.push(spec);
      state.push({ Names: [`/${spec.name}`], Labels: spec.Labels, ImageID: spec.Image || 'created', Running: true });
      return { start: async () => {} };
    },
  };
}

const workerSpec = {
  id: 'us-21',
  egressName: 'xsafe-egress-us-21',
  hostData: '/host/data',
  token: 'token',
  egressSha: 'conf-1',
  dnsServers: ['1.1.1.1'],
};

test('a worker built from an older image is recreated even when its config did not change', async () => {
  const docker = fakeDocker([
    {
      Names: ['/xsafe-worker-us-21'],
      Labels: { 'xsafe.egress-sha': 'conf-1' },
      ImageID: 'sha256:oldimage',
    },
  ]);
  await ensureWorker(docker, { ...workerSpec, imageId: 'sha256:newimage' });
  assert.deepEqual(docker.calls.removed, ['xsafe-worker-us-21'], 'the stale worker is removed');
  assert.equal(docker.calls.created.length, 1, 'and replaced');
  assert.equal(docker.calls.created[0].Labels['xsafe.image-id'], 'sha256:newimage');
});

test('a worker on the current image is left alone', async () => {
  const docker = fakeDocker([
    { Names: ['/xsafe-worker-us-21'], Labels: { 'xsafe.egress-sha': 'conf-1' }, ImageID: 'sha256:newimage' },
  ]);
  await ensureWorker(docker, { ...workerSpec, imageId: 'sha256:newimage' });
  assert.deepEqual(docker.calls.removed, []);
  assert.equal(docker.calls.created.length, 0);
});

test('a recreated egress container takes its worker with it', async () => {
  const docker = fakeDocker([
    { Names: ['/xsafe-worker-us-21'], Labels: { 'xsafe.egress-sha': 'conf-1' }, ImageID: 'sha256:newimage' },
  ]);
  await ensureWorker(docker, { ...workerSpec, imageId: 'sha256:newimage', egressRecreated: true });
  assert.deepEqual(docker.calls.removed, ['xsafe-worker-us-21']);
  assert.equal(docker.calls.created.length, 1);
});

test('an egress container from an older image is recreated', async () => {
  const docker = fakeDocker([
    {
      Names: ['/xsafe-egress-us-21'],
      Labels: { 'xsafe.conf-sha': 'conf-1' },
      ImageID: 'sha256:oldegress',
    },
  ]);
  const result = await ensureEgress(docker, {
    id: 'us-21',
    hostConfigFile: '/host/data/wg/us-21.conf',
    network: 'xsafe',
    confSha: 'conf-1',
    imageId: 'sha256:newegress',
  });
  assert.equal(result.created, true);
  assert.deepEqual(docker.calls.removed, ['xsafe-egress-us-21']);
});

test('an unknown image id never causes churn, and sha256 prefixes compare equal', () => {
  assert.equal(sameImage('sha256:abc', 'abc'), true);
  assert.equal(sameImage('sha256:abc', 'sha256:abd'), false);
  assert.equal(sameImage('', 'sha256:abc'), true);
  assert.equal(sameImage('sha256:abc', ''), true);
});

test('the two blocker levels are ordered: aggressive is standard plus more', () => {
  const standard = rulesFor('standard');
  const aggressive = rulesFor('aggressive');
  for (const domain of standard.domains) assert.ok(aggressive.domains.includes(domain), `${domain} must stay in aggressive`);
  for (const selector of standard.cosmetic) assert.ok(aggressive.cosmetic.includes(selector));
  assert.ok(aggressive.domains.length > standard.domains.length);
  assert.ok(aggressive.cosmetic.length > standard.cosmetic.length);

  // The visible difference the toolbar shows.
  const counts = summary();
  assert.equal(counts.standard.domains, standard.domains.length);
  assert.equal(counts.aggressive.adds.domains, aggressive.domains.length - standard.domains.length);
  assert.ok(counts.aggressive.adds.domains > 0);
  assert.ok(counts.aggressive.adds.cosmetic > 0);

  // Every rule declares a known level and category, so a typo cannot silently
  // create a rule that no level ever loads.
  for (const rule of DOMAIN_RULES) {
    assert.ok(['standard', 'aggressive'].includes(rule.level), `${rule.domain} has a level`);
    assert.ok(['ads', 'tracking', 'annoyance'].includes(rule.category), `${rule.domain} has a category`);
  }
  for (const rule of COSMETIC_RULES) assert.ok(['standard', 'aggressive'].includes(rule.level));
});

test('the blocker decision refuses a listed host and nothing else', () => {
  const on = { enabled: true, level: 'standard' };
  assert.equal(blockedRequest('https://doubleclick.net/pixel', on).rule, 'doubleclick.net');
  assert.equal(blockedRequest('https://stats.g.doubleclick.net/x', on).rule, 'doubleclick.net');
  assert.equal(blockedRequest('https://example.com/', on), null);
  assert.equal(blockedRequest('https://doubleclick.net.example.com/', on), null, 'suffix, not substring');
  assert.equal(blockedRequest('https://popads.net/a', on), null, 'aggressive-only host at the standard level');
  assert.equal(blockedRequest('https://popads.net/a', { enabled: true, level: 'aggressive' }).rule, 'popads.net');
  assert.equal(blockedRequest('https://doubleclick.net/x', { enabled: false, level: 'aggressive' }), null, 'off blocks nothing');
  assert.equal(blockedRequest('data:text/plain,hi', on), null);
});

test('the served service worker carries both rule levels and the refusal path', () => {
  const script = serviceWorkerScript();
  assert.match(script, /XSAFE_RULES = /);
  assert.match(script, /uv\.route\(event\)/);
  assert.match(script, /x-xsafe-blocked/);
  assert.match(script, /_blocker/);
  // event.request.url is absolute while __uv$config.prefix is a path: the
  // blocker must strip the origin or it never matches a single request.
  assert.match(script, /location\.origin \+ __uv\$config\.prefix/);
  // The rule sets in the script are the same ones the tests just checked.
  const match = script.match(/const XSAFE_RULES = (\{.*?\});\n/s);
  assert.ok(match, 'the rules are embedded as JSON');
  const embedded = JSON.parse(match[1]);
  assert.deepEqual(embedded.standard.domains, rulesFor('standard').domains);
  assert.deepEqual(embedded.aggressive.domains, rulesFor('aggressive').domains);
  assert.deepEqual(embedded.aggressive.cosmetic, rulesFor('aggressive').cosmetic);
});

test('a session starts with the blocker on at the standard level and remembers changes', async () => {
  const dir = tmpDir('blocker-store');
  const store = await new SessionStore({ dir, config: 'us-21' }).load();
  const session = store.create({ label: 'blocker' });
  assert.deepEqual(session.blocker, { enabled: true, level: 'standard' });
  assert.equal(session.blocked, 0);

  assert.deepEqual(store.setBlocker(session.hash, { enabled: false }), { enabled: false, level: 'standard' });
  assert.deepEqual(store.setBlocker(session.hash, { level: 'aggressive' }), { enabled: false, level: 'aggressive' });
  assert.deepEqual(store.setBlocker(session.hash, { level: 'nonsense' }), { enabled: false, level: 'aggressive' }, 'unknown levels are ignored');
  assert.equal(store.addBlocked(session.hash, 4), 4);
  assert.equal(store.addBlocked(session.hash, 0), 4);

  // Reload from disk: the state is part of the session document.
  await store.flush();
  const again = await new SessionStore({ dir, config: 'us-21' }).load();
  assert.deepEqual(again.get(session.hash).blocker, { enabled: false, level: 'aggressive' });
});
