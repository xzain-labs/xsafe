import fs from 'node:fs';
import path from 'node:path';

/**
 * Minimal .env loader. Real environment variables always win, so container
 * environments and `docker compose` values are never overridden by a stray file.
 */
export function loadEnvFile(file = path.resolve(process.cwd(), '.env')) {
  if (!fs.existsSync(file)) return;
  const text = fs.readFileSync(file, 'utf8');
  for (const line of text.split('\n')) {
    const match = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (!match) continue;
    const [, key, rawValue] = match;
    if (process.env[key] !== undefined) continue;
    let value = rawValue;
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    process.env[key] = value;
  }
}

loadEnvFile();

const role = (process.env.XSAFE_ROLE || 'router').toLowerCase();
const isWorker = role === 'worker';

export const config = {
  role,
  isWorker,
  port: Number(process.env.PORT || (isWorker ? 8081 : 8080)),
  configsDir: path.resolve(process.env.XSAFE_CONFIGS_DIR || './configs'),
  dataDir: path.resolve(process.env.XSAFE_DATA_DIR || './data'),
  adminToken: process.env.XSAFE_ADMIN_TOKEN || '',
  defaultConfig: process.env.XSAFE_DEFAULT_CONFIG || '',
  configId: (process.env.XSAFE_CONFIG || '').toLowerCase(),
  internalTokenFile: path.resolve(
    process.env.XSAFE_INTERNAL_TOKEN_FILE || path.join(process.env.XSAFE_DATA_DIR || './data', '.internal-token'),
  ),
  internalToken: process.env.XSAFE_INTERNAL_TOKEN || '',
  workerPort: Number(process.env.XSAFE_WORKER_PORT || 8081),
  publicBase: (process.env.XSAFE_PUBLIC_BASE || '').replace(/\/+$/, ''),
  version: process.env.XSAFE_VERSION || '0.1.0',
  gitSha: process.env.XSAFE_GIT_SHA || 'unknown',
  production: process.env.NODE_ENV === 'production',
};

export function workerUrl(configId) {
  const explicit = process.env[`XSAFE_WORKER_URL_${configId.toUpperCase().replace(/-/g, '_')}`];
  if (explicit) return explicit.replace(/\/+$/, '');
  return `http://xsafe-egress-${configId}:${config.workerPort}`;
}
