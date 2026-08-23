import type { FastifyInstance } from 'fastify';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { env } from '@leadline/shared';

const publicDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../public');

/**
 * Serves the embed snippet.
 *
 * Read once at boot: it is a few kilobytes and it never changes while the
 * process is alive. Cached for five minutes at the edge, which is short enough
 * that a fix reaches every client site the same afternoon.
 */
export default async function snippetRoutes(app: FastifyInstance) {
  const minified = path.join(publicDir, 'f.min.js');
  const source = path.join(publicDir, 'f.js');

  let body: string;
  try {
    body = await readFile(env.NODE_ENV === 'development' ? source : minified, 'utf8');
  } catch {
    app.log.warn('f.min.js missing, serving unminified snippet — run pnpm build:snippet');
    body = await readFile(source, 'utf8');
  }

  const etag = `"${createHash('sha256').update(body).digest('hex').slice(0, 16)}"`;

  app.get('/f.js', async (req, reply) => {
    // Set on *both* the 200 and the 304, before the early return.
    //
    // Helmet defaults cross-origin-resource-policy to same-origin, which blocks
    // the <script> tag on every client site with ERR_BLOCKED_BY_RESPONSE. This
    // file is public by definition — it is meant to be loaded from domains we
    // do not own.
    //
    // Setting it only on the 200 is the subtle version of the same bug, and it
    // is worse: the first ever page view works, the browser caches the script,
    // and every visit after that revalidates with If-None-Match, gets a 304
    // carrying Helmet's same-origin default, and is blocked. The form then
    // silently falls back to a native submit and the lead is lost.
    reply
      .header('cache-control', 'public, max-age=300')
      .header('access-control-allow-origin', '*')
      .header('cross-origin-resource-policy', 'cross-origin')
      .header('etag', etag);

    if (req.headers['if-none-match'] === etag) return reply.code(304).send();

    return reply.header('content-type', 'application/javascript; charset=utf-8').send(body);
  });
}
