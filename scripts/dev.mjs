/* Local development: one worker for a dev config plus the router, no Docker.
   WireGuard is not involved here; the worker runs on the host network, which is
   exactly the code path the containers use, minus the tunnel. */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const root = path.resolve(import.meta.dirname, '..');
const devConfigs = path.join(os.tmpdir(), 'xsafe-dev-configs');
const dataDir = path.join(root, 'data');
const configId = process.env.XSAFE_DEV_CONFIG || 'us-21';
const routerPort = Number(process.env.XSAFE_DEV_PORT || 8080);
const workerPort = routerPort + 1;
const token = 'dev-internal-token';

fs.mkdirSync(devConfigs, { recursive: true });
fs.mkdirSync(dataDir, { recursive: true });
fs.writeFileSync(
  path.join(devConfigs, `${configId}.conf`),
  `# placeholder for local development, no tunnel is used\n# drop real Proton configs into ./configs for docker compose\n`,
);

const common = {
  ...process.env,
  XSAFE_DATA_DIR: dataDir,
  XSAFE_CONFIGS_DIR: devConfigs,
  XSAFE_INTERNAL_TOKEN: token,
  XSAFE_INTERNAL_TOKEN_FILE: path.join(dataDir, '.internal-token'),
};

const children = [];

function run(name, env) {
  const child = spawn(process.execPath, [path.join(root, 'src', 'index.js')], {
    env: { ...common, ...env },
    stdio: ['ignore', 'inherit', 'inherit'],
  });
  child.on('exit', (code) => {
    if (code !== 0 && code !== null) {
      console.error(`[dev] ${name} exited with ${code}`);
      shutdown();
    }
  });
  children.push(child);
  return child;
}

run('worker', {
  XSAFE_ROLE: 'worker',
  XSAFE_CONFIG: configId,
  PORT: String(workerPort),
});

run('router', {
  XSAFE_ROLE: 'router',
  PORT: String(routerPort),
  [`XSAFE_WORKER_URL_${configId.toUpperCase().replace(/-/g, '_')}`]: `http://127.0.0.1:${workerPort}`,
});

console.log(`\nxsafe dev\n  dashboard  http://localhost:${routerPort}/\n  session    http://localhost:${routerPort}/${configId}/example.com\n`);

function shutdown() {
  for (const child of children) child.kill('SIGTERM');
  process.exit(0);
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
