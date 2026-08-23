import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createTestTenant, dropTestTenant } from '../../tests/helpers.js';
import { withAdmin, sql } from '../../shared/src/db.js';
import { enqueue } from '../../shared/src/jobs.js';
import { claimJobs, runJob, backoffSeconds, createWorker } from '../src/runner.js';
import type { JobHandler } from '../src/registry.js';

const failing: JobHandler = async () => {
  throw new Error('boom');
};

describe('job runner', () => {
  let tenantId: string;

  beforeAll(async () => {
    tenantId = (await createTestTenant('jobs')).id;
  });

  afterAll(async () => {
    await dropTestTenant(tenantId);
  });

  it('two workers never claim the same job', async () => {
    await withAdmin((db) => db.query('delete from jobs where tenant_id = $1', [tenantId]));
    for (let i = 0; i < 10; i++) await enqueue(tenantId, 'noop', { i });

    const [a, b] = await Promise.all([claimJobs(10), claimJobs(10)]);
    const ids = [...a, ...b].map((j) => j.id);

    // The property under test: FOR UPDATE SKIP LOCKED means no job is ever
    // handed to two claimants.
    expect(new Set(ids).size).toBe(ids.length);

    // Deliberately not asserting that these two calls claimed all ten. A dev
    // worker polling the same database will claim some of them first, which is
    // this working rather than failing - so assert on the outcome instead:
    // every job got claimed by exactly one of the racers, and none was left.
    const [remaining] = await sql<{ pending: number }>(
      `select count(*) filter (where status = 'pending')::int as pending
         from jobs where tenant_id = $1`,
      [tenantId],
    );
    expect(remaining!.pending).toBe(0);
  });

  it('runs a registered handler and marks the job done', async () => {
    await withAdmin((db) => db.query('delete from jobs where tenant_id = $1', [tenantId]));
    let ran = 0;
    const id = await enqueue(tenantId, 'noop', { hello: 'world' });
    const [job] = await claimJobs(1);
    expect(job!.id).toBe(id);

    const outcome = await runJob(job!, { noop: (async () => { ran++; }) as never });
    expect(outcome).toBe('done');
    expect(ran).toBe(1);

    const [row] = await sql<{ status: string; attempts: number }>(
      'select status, attempts from jobs where id = $1',
      [id],
    );
    expect(row!.status).toBe('done');
    expect(row!.attempts).toBe(1);
  });

  it('retries a throwing handler with exponential backoff', async () => {
    await withAdmin((db) => db.query('delete from jobs where tenant_id = $1', [tenantId]));
    const id = await enqueue(tenantId, 'fail_forever', {});
    const [job] = await claimJobs(1);

    const outcome = await runJob(job!, { fail_forever: failing as never });
    expect(outcome).toBe('pending');

    const [row] = await sql<{ status: string; attempts: number; last_error: string; delay: number }>(
      `select status, attempts, last_error,
              extract(epoch from (run_after - now()))::int as delay
         from jobs where id = $1`,
      [id],
    );
    expect(row!.status).toBe('pending');
    expect(row!.attempts).toBe(1);
    expect(row!.last_error).toContain('boom');
    // First retry is scheduled ~30s out (BACKOFF_SECONDS[0]).
    expect(row!.delay).toBeGreaterThan(20);
    expect(row!.delay).toBeLessThanOrEqual(30);
  });

  it('marks a job failed once attempts are exhausted, and stops retrying', async () => {
    await withAdmin((db) => db.query('delete from jobs where tenant_id = $1', [tenantId]));
    const id = await enqueue(tenantId, 'fail_forever', {}, { maxAttempts: 2 });

    for (let i = 0; i < 2; i++) {
      const [job] = await claimJobs(1);
      expect(job).toBeTruthy();
      await runJob(job!, { fail_forever: failing as never });
      await sql('update jobs set run_after = now() where id = $1', [id]);
    }

    const [row] = await sql<{ status: string; attempts: number }>(
      'select status, attempts from jobs where id = $1',
      [id],
    );
    expect(row!.status).toBe('failed');
    expect(row!.attempts).toBe(2);

    // A failed job is not claimable again.
    const more = await claimJobs(5);
    expect(more.find((j) => j.id === id)).toBeUndefined();
  });

  it('an unregistered job type fails loudly instead of sitting pending', async () => {
    await withAdmin((db) => db.query('delete from jobs where tenant_id = $1', [tenantId]));
    const id = await enqueue(tenantId, 'not_a_real_type', {}, { maxAttempts: 1 });
    const [job] = await claimJobs(1);
    await runJob(job!, {});

    const [row] = await sql<{ status: string; last_error: string }>(
      'select status, last_error from jobs where id = $1',
      [id],
    );
    expect(row!.status).toBe('failed');
    expect(row!.last_error).toContain('No handler registered');
  });

  it('dedupe key collapses duplicate enqueues while one is still pending', async () => {
    await withAdmin((db) => db.query('delete from jobs where tenant_id = $1', [tenantId]));
    const first = await enqueue(tenantId, 'noop', {}, { dedupeKey: 'daily-report' });
    const second = await enqueue(tenantId, 'noop', {}, { dedupeKey: 'daily-report' });
    expect(first).toBeTruthy();
    expect(second).toBeNull();
  });

  it('a full tick claims, runs and completes queued work', async () => {
    await withAdmin((db) => db.query('delete from jobs where tenant_id = $1', [tenantId]));
    let ran = 0;
    for (let i = 0; i < 3; i++) await enqueue(tenantId, 'noop', { i });

    const worker = createWorker({
      registry: { noop: (async () => { ran++; }) as never },
      batchSize: 5,
      // Scoped to this test's job type: tick() otherwise claims every pending
      // job in the database, including other tenants' real work.
      types: ['noop'],
    });
    const result = await worker.tick();

    expect(result).toEqual({ claimed: 3, succeeded: 3, failed: 0 });
    expect(ran).toBe(3);
  });

  it('backoff schedule is 30s, 2m, 10m, 1h and then holds', () => {
    expect(backoffSeconds(1)).toBe(30);
    expect(backoffSeconds(2)).toBe(120);
    expect(backoffSeconds(3)).toBe(600);
    expect(backoffSeconds(4)).toBe(3600);
    expect(backoffSeconds(9)).toBe(3600);
  });
});
