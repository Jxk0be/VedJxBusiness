import { env, closePool, warnIfLinksAreLocal } from '@leadline/shared';
import { buildServer } from './server.js';

const app = await buildServer();

warnIfLinksAreLocal((message) => app.log.warn(message));

try {
  await app.listen({ port: env.PORT, host: '0.0.0.0' });
} catch (err) {
  app.log.error({ err }, 'failed to start');
  process.exit(1);
}

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    app.log.info({ signal }, 'shutting down api');
    void app
      .close()
      .then(closePool)
      .then(() => process.exit(0))
      .catch(() => process.exit(1));
  });
}
