import type { FastifyInstance } from 'fastify';
import { sql } from '@leadline/shared';

export default async function healthRoutes(app: FastifyInstance) {
  app.get('/health', async (_req, reply) => {
    try {
      await sql('select 1');
      return { ok: true, db: 'up', uptime: Math.round(process.uptime()) };
    } catch (err) {
      app.log.error({ err }, 'health check failed');
      return reply.code(503).send({ ok: false, db: 'down' });
    }
  });
}
