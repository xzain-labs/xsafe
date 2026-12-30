import { config } from './env.js';

if (config.role === 'worker') {
  const { startWorker } = await import('./worker.js');
  await startWorker();
} else {
  const { startRouter } = await import('./router.js');
  await startRouter();
}
