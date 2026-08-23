import type { FastifyInstance, FastifyRequest } from 'fastify';
import fp from 'fastify-plugin';
import { sql, type Tenant } from '@leadline/shared';

const TTL_MS = 60_000;

interface CacheEntry<T> {
  value: T;
  expires: number;
}

let domainCache: CacheEntry<Set<string>> | null = null;
const siteKeyCache = new Map<string, CacheEntry<Tenant | null>>();

/** Hostnames of every non-cancelled tenant. Drives the CORS allowlist. */
export async function allowedDomains(): Promise<Set<string>> {
  if (domainCache && domainCache.expires > Date.now()) return domainCache.value;
  const rows = await sql<{ domain: string }>(
    `select domain from tenants where domain is not null and status <> 'cancelled'`,
  );
  const set = new Set<string>();
  for (const { domain } of rows) {
    const host = domain.replace(/^https?:\/\//, '').replace(/\/.*$/, '').toLowerCase();
    set.add(host);
    set.add(`www.${host}`);
  }
  domainCache = { value: set, expires: Date.now() + TTL_MS };
  return set;
}

export async function tenantBySiteKey(siteKey: string): Promise<Tenant | null> {
  const hit = siteKeyCache.get(siteKey);
  if (hit && hit.expires > Date.now()) return hit.value;

  const rows = await sql<Tenant>(
    `select * from tenants where site_key = $1 and status in ('active', 'onboarding') limit 1`,
    [siteKey],
  );
  const tenant = rows[0] ?? null;
  siteKeyCache.set(siteKey, { value: tenant, expires: Date.now() + TTL_MS });
  return tenant;
}

export function clearTenantCache(): void {
  domainCache = null;
  siteKeyCache.clear();
}

function extractSiteKey(req: FastifyRequest): string | null {
  const header = req.headers['x-site-key'];
  if (typeof header === 'string' && header) return header;
  const body = req.body as { siteKey?: unknown } | undefined;
  if (body && typeof body.siteKey === 'string') return body.siteKey;
  const query = req.query as { siteKey?: unknown } | undefined;
  if (query && typeof query.siteKey === 'string') return query.siteKey;
  return null;
}

declare module 'fastify' {
  interface FastifyRequest {
    tenant?: Tenant;
  }
  interface FastifyInstance {
    /** preHandler: resolves the public site key to a tenant or 401s. */
    requireTenant: (req: FastifyRequest, reply: import('fastify').FastifyReply) => Promise<void>;
  }
}

export default fp(async function tenantPlugin(app: FastifyInstance) {
  app.decorateRequest('tenant', undefined);

  app.decorate('requireTenant', async function requireTenant(req, reply) {
    const siteKey = extractSiteKey(req);
    if (!siteKey) {
      await reply.code(401).send({ error: 'missing_site_key' });
      return;
    }
    const tenant = await tenantBySiteKey(siteKey);
    if (!tenant) {
      req.log.warn({ siteKey: siteKey.slice(0, 8) }, 'unknown site key');
      await reply.code(401).send({ error: 'unknown_site_key' });
      return;
    }
    req.tenant = tenant;
  });
});
