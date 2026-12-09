import { loadConfig } from './config.js';
import { startServer } from './server.js';
import { logger } from './lib/logger.js';

const config = loadConfig();
const instance = await startServer(config);

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    instance
      .stop()
      .then(() => process.exit(0))
      .catch((err) => {
        logger.error({ err }, 'shutdown failed');
        process.exit(1);
      });
  });
}
