/**
 * Applies supabase/migrations/*.sql in filename order against DATABASE_URL and
 * records what ran in app_migrations.
 *
 * The Supabase CLI needs Docker for a local stack; this runs the same SQL
 * against any Postgres (local or hosted) with nothing but a connection string.
 *
 *   pnpm db:push          apply pending migrations
 *   pnpm db:reset --yes   drop LeadLine's objects, then apply everything
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { pool, sql, closePool } from '../shared/src/db.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const migrationsDir = path.resolve(here, '../supabase/migrations');

const TABLES = [
  'report_runs', 'inbound_emails', 'events', 'jobs', 'follow_ups', 'quotes',
  'messages', 'domains', 'leads', 'profile_drafts', 'owner_users', 'business_profiles',
  'tenants', 'app_migrations',
];

async function reset(): Promise<void> {
  if (!process.argv.includes('--yes')) {
    throw new Error('db:reset drops every LeadLine table. Re-run with --yes to confirm.');
  }
  console.log('Dropping LeadLine objects...');
  for (const t of TABLES) await sql(`drop table if exists public.${t} cascade`);
  for (const fn of ['set_tenant_context(uuid)', 'current_tenant_id()', 'set_updated_at()']) {
    await sql(`drop function if exists public.${fn} cascade`);
  }
}

async function main(): Promise<void> {
  if (process.argv.includes('--reset')) await reset();

  await sql(`create table if not exists public.app_migrations (
    name text primary key,
    applied_at timestamptz not null default now()
  )`);

  const applied = new Set(
    (await sql<{ name: string }>('select name from app_migrations')).map((r) => r.name),
  );

  const files = (await fs.readdir(migrationsDir)).filter((f) => f.endsWith('.sql')).sort();
  let ran = 0;

  for (const file of files) {
    if (applied.has(file)) {
      console.log(`  skip  ${file}`);
      continue;
    }
    const text = await fs.readFile(path.join(migrationsDir, file), 'utf8');
    const client = await pool.connect();
    try {
      await client.query('begin');
      await client.query(text);
      await client.query('insert into app_migrations (name) values ($1)', [file]);
      await client.query('commit');
      console.log(`  apply ${file}`);
      ran++;
    } catch (err) {
      await client.query('rollback').catch(() => {});
      console.error(`\nMigration failed: ${file}\n`);
      throw err;
    } finally {
      client.release();
    }
  }

  console.log(ran === 0 ? '\nNothing to apply. Database is up to date.' : `\nApplied ${ran} migration(s).`);
}

main()
  .then(closePool)
  .catch(async (err) => {
    console.error(err instanceof Error ? err.message : err);
    await closePool().catch(() => {});
    process.exit(1);
  });
