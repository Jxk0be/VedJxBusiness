import { withAdmin } from '../shared/src/db.js';

/**
 * The suite talks to a real Postgres — RLS and FOR UPDATE SKIP LOCKED are the
 * things under test and neither can be faked. Set DATABASE_URL in .env first;
 * without it the env check fails immediately with instructions.
 */
export async function createTestTenant(label: string): Promise<{ id: string; slug: string }> {
  const slug = `test-${label}-${Math.random().toString(36).slice(2, 10)}`;
  return withAdmin(async (db) => {
    const { rows } = await db.query<{ id: string }>(
      `insert into tenants (name, slug, status) values ($1, $2, 'active') returning id`,
      [`Test ${label}`, slug],
    );
    return { id: rows[0]!.id, slug };
  });
}

export async function dropTestTenant(id: string): Promise<void> {
  await withAdmin((db) => db.query('delete from tenants where id = $1', [id]));
}
