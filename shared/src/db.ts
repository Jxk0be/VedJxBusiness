import pg from 'pg';
import { env } from './env.js';

// bigint columns (est_value_cents, amount_cents) fit comfortably in a JS number
// at the scale of a service business; return them as numbers, not strings.
pg.types.setTypeParser(pg.types.builtins.INT8, (v) => Number(v));

const isLocal = /(localhost|127\.0\.0\.1)/.test(env.DATABASE_URL);

export const pool = new pg.Pool({
  connectionString: env.DATABASE_URL,
  max: 10,
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 10_000,
  ...(isLocal ? {} : { ssl: { rejectUnauthorized: false } }),
});

export type Db = pg.PoolClient;

/**
 * Run `fn` inside a transaction scoped to one tenant.
 *
 * Two things happen before the callback and they are inseparable on purpose:
 *   SET LOCAL ROLE app_api  -> drops owner privileges, so RLS actually applies
 *   set_tenant_context()    -> sets the app.tenant_id the policies read
 *
 * Every request-scoped query in the API and every job handler goes through
 * here. Forgetting a WHERE clause then returns nothing instead of everything.
 */
export async function withTenant<T>(tenantId: string, fn: (db: Db) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('begin');
    await client.query('set local role app_api');
    await client.query('select set_tenant_context($1::uuid)', [tenantId]);
    const result = await fn(client);
    await client.query('commit');
    return result;
  } catch (err) {
    await client.query('rollback').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Run `fn` as the owner role, bypassing RLS. For migrations, seeding, tenant
 * provisioning and cross-tenant internal reporting only. If you are reaching
 * for this inside a request handler, you probably want withTenant.
 */
export async function withAdmin<T>(fn: (db: Db) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('begin');
    const result = await fn(client);
    await client.query('commit');
    return result;
  } catch (err) {
    await client.query('rollback').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/** One-shot admin query outside a transaction. */
export async function sql<R extends pg.QueryResultRow = pg.QueryResultRow>(
  text: string,
  params: unknown[] = [],
): Promise<R[]> {
  const res = await pool.query<R>(text, params as never[]);
  return res.rows;
}

export async function closePool(): Promise<void> {
  await pool.end();
}
