import Fastify, { type FastifyInstance } from 'fastify';
import helmet from '@fastify/helmet';
import multipart from '@fastify/multipart';
import cors from '@fastify/cors';
import { randomUUID } from 'node:crypto';
import { env } from '@leadline/shared';
import tenantPlugin, { allowedDomains } from './plugins/tenant.js';
import healthRoutes from './routes/health.js';
import webhookRoutes from './routes/webhooks.js';
import leadRoutes from './routes/leads.js';
import snippetRoutes from './routes/snippet.js';
import leadLinkRoutes from './routes/lead-link.js';
import inboundRoutes from './routes/inbound.js';
import intakeRoutes from './routes/intake.js';
import adminRoutes from './routes/admin.js';
import ownerAppRoutes from './routes/owner-app.js';

export async function buildServer(): Promise<FastifyInstance> {
  const app = Fastify({
    logger: {
      level: env.LOG_LEVEL,
      ...(env.NODE_ENV === 'development'
        ? { transport: { target: 'pino-pretty', options: { colorize: true, translateTime: 'HH:MM:ss' } } }
        : {}),
    },
    genReqId: (req) => (req.headers['x-request-id'] as string) ?? randomUUID(),
    trustProxy: true,
    // Report links carry a signed token as a path param. Fastify's default cap
    // is 100 characters and answers 414 above it, which would break every row
    // of the Monday email.
    routerOptions: { maxParamLength: 256 },
  });

  // Webhook signatures are computed over the exact bytes sent, so keep the raw
  // string around; re-serializing the parsed object would change it.
  app.addContentTypeParser(
    'application/json',
    { parseAs: 'string' },
    (req, body: string, done) => {
      (req as { rawBody?: string }).rawBody = body;
      try {
        done(null, body.length === 0 ? {} : JSON.parse(body));
      } catch (err) {
        (err as { statusCode?: number }).statusCode = 400;
        done(err as Error, undefined);
      }
    },
  );

  // The lead page posts a plain HTML form — no JS, so it works in every email
  // client's in-app browser and on bad signal. Parsed here rather than pulling
  // in @fastify/formbody for eight lines.
  app.addContentTypeParser(
    'application/x-www-form-urlencoded',
    { parseAs: 'string' },
    (_req, body: string, done) => {
      const params = new URLSearchParams(body);
      const out: Record<string, string> = {};
      for (const [key, value] of params) out[key] = value;
      done(null, out);
    },
  );

  // Photos from the after-hours intake page. Bounded here as well as in the
  // handler so an oversized upload is rejected before it is buffered.
  await app.register(multipart, {
    limits: { fileSize: 10 * 1024 * 1024, files: 6, fields: 10 },
  });

  await app.register(helmet, { contentSecurityPolicy: false });

  // Only registered tenant domains may call the API from a browser. The list
  // comes from the tenants table and is cached for 60s, so adding a client
  // does not need a redeploy.
  await app.register(cors, {
    origin: async (origin: string | undefined) => {
      if (!origin) return true; // curl, server-to-server, same-origin
      let host: string;
      try {
        host = new URL(origin).hostname.toLowerCase();
      } catch {
        return false;
      }
      if (env.NODE_ENV !== 'production' && (host === 'localhost' || host === '127.0.0.1')) {
        return true;
      }
      const domains = await allowedDomains();
      return domains.has(host);
    },
    methods: ['GET', 'POST', 'PATCH', 'PUT', 'OPTIONS'],
    // authorization is the ops dashboard, which is served from a Vite dev
    // server on localhost rather than from this origin.
    allowedHeaders: ['content-type', 'x-site-key', 'x-request-id', 'authorization'],
    // The owner app is a separate origin sending a session cookie. Without
    // this the browser drops the cookie on every request and the app looks
    // permanently logged out. Safe because `origin` above is an allowlist:
    // credentials are only ever echoed back to a registered tenant domain.
    credentials: true,
    maxAge: 86400,
  });

  await app.register(tenantPlugin);

  app.addHook('onSend', async (req, reply) => {
    reply.header('x-request-id', String(req.id));
  });

  await app.register(healthRoutes);
  await app.register(webhookRoutes);
  await app.register(leadRoutes);
  await app.register(snippetRoutes);
  await app.register(leadLinkRoutes);
  await app.register(inboundRoutes);
  await app.register(intakeRoutes);
  await app.register(adminRoutes);
  await app.register(ownerAppRoutes);

  app.setErrorHandler((err: Error & { statusCode?: number }, req, reply) => {
    req.log.error({ err }, 'request failed');
    const status = err.statusCode ?? 500;
    return reply
      .code(status)
      .send({ error: status >= 500 ? 'internal_error' : err.message, requestId: req.id });
  });

  return app;
}
