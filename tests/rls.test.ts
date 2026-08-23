import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createTestTenant, dropTestTenant } from './helpers.js';
import { pool, withAdmin, withTenant } from '../shared/src/db.js';

/**
 * Phase 0 acceptance: tenant isolation is enforced by the database, not by
 * remembering to write a WHERE clause.
 */
describe('row level security', () => {
  let tenantA: string;
  let tenantB: string;

  beforeAll(async () => {
    tenantA = (await createTestTenant('rls-a')).id;
    tenantB = (await createTestTenant('rls-b')).id;
    await withAdmin(async (db) => {
      await db.query(
        `insert into leads (tenant_id, name, message) values ($1, 'A One', 'a1'), ($1, 'A Two', 'a2')`,
        [tenantA],
      );
      await db.query(`insert into leads (tenant_id, name, message) values ($1, 'B One', 'b1')`, [
        tenantB,
      ]);
    });
  });

  afterAll(async () => {
    await dropTestTenant(tenantA);
    await dropTestTenant(tenantB);
  });

  it('returns zero rows when no tenant context is set', async () => {
    const client = await pool.connect();
    try {
      await client.query('begin');
      await client.query('set local role app_api');
      const { rows } = await client.query('select id from leads');
      expect(rows).toHaveLength(0);
      await client.query('rollback');
    } finally {
      client.release();
    }
  });

  it('returns only the current tenant rows with context set', async () => {
    const namesA = await withTenant(tenantA, async (db) => {
      const { rows } = await db.query<{ name: string }>('select name from leads order by name');
      return rows.map((r) => r.name);
    });
    expect(namesA).toEqual(['A One', 'A Two']);

    const namesB = await withTenant(tenantB, async (db) => {
      const { rows } = await db.query<{ name: string }>('select name from leads order by name');
      return rows.map((r) => r.name);
    });
    expect(namesB).toEqual(['B One']);
  });

  it('cannot read another tenant rows even by explicit id', async () => {
    const rows = await withTenant(tenantA, async (db) => {
      const res = await db.query('select id from leads where tenant_id = $1', [tenantB]);
      return res.rows;
    });
    expect(rows).toHaveLength(0);
  });

  it('cannot write a row belonging to another tenant', async () => {
    await expect(
      withTenant(tenantA, (db) =>
        db.query(`insert into leads (tenant_id, name) values ($1, 'smuggled')`, [tenantB]),
      ),
    ).rejects.toThrow(/row-level security/i);
  });

  it('the seed tenant profile is readable in its own context', async () => {
    const seed = await withAdmin(async (db) => {
      const { rows } = await db.query<{ id: string }>(
        `select id from tenants where slug = 'volunteer-heat-air'`,
      );
      return rows[0]?.id ?? null;
    });
    if (!seed) return; // seed not run in this environment
    const profile = await withTenant(seed, async (db) => {
      const { rows } = await db.query('select services, timezone from business_profiles');
      return rows[0];
    });
    expect(profile).toBeTruthy();
  });
});
