import { withAdmin, withTenant, sql, logger, type Db, type Job } from '@leadline/shared';
import type { Registry } from './registry.js';

/** Retry schedule. Index = attempt number that just failed (1-based). */
export const BACKOFF_SECONDS = [30, 120, 600, 3600] as const;

export function backoffSeconds(attempts: number): number {
  const idx = Math.min(Math.max(attempts, 1), BACKOFF_SECONDS.length) - 1;
  return BACKOFF_SECONDS[idx] ?? BACKOFF_SECONDS[BACKOFF_SECONDS.length - 1]!;
}

export interface WorkerOptions {
  registry: Registry;
  pollMs?: number;
  batchSize?: number;
  /** A job stuck in 'running' longer than this is assumed dead and requeued. */
  stalledAfterSeconds?: number;
  name?: string;
  /**
   * Only claim these job types. Omit to claim everything, which is what a
   * single worker should do — an unregistered type then fails loudly instead
   * of sitting pending forever. Set it only when running a worker dedicated to
   * one class of work.
   */
  types?: string[];
}

export interface TickResult {
  claimed: number;
  succeeded: number;
  failed: number;
}

/**
 * Claim up to `limit` jobs.
 *
 * FOR UPDATE SKIP LOCKED is what lets a second worker run without either of
 * them sending the same customer the same email twice: the row is locked for
 * the duration of the claiming transaction and the other worker walks past it.
 * attempts is incremented at claim time, so a process that dies mid-job still
 * burns an attempt instead of retrying forever.
 */
export async function claimJobs(
  limit: number,
  opts: { db?: Db; types?: string[] } = {},
): Promise<Job[]> {
  const run = async (client: Db) => {
    const { rows } = await client.query<Job>(
      `with claimed as (
         select id from jobs
         where status = 'pending'
           and run_after <= now()
           and ($2::text[] is null or type = any($2::text[]))
         order by run_after
         for update skip locked
         limit $1
       )
       update jobs j
          set status = 'running', started_at = now(), attempts = j.attempts + 1
         from claimed c
        where j.id = c.id
       returning j.*`,
      [limit, opts.types ?? null],
    );
    return rows;
  };
  return opts.db ? run(opts.db) : withAdmin(run);
}

/** Requeue jobs whose worker died while they were running. */
export async function requeueStalled(stalledAfterSeconds: number): Promise<number> {
  const rows = await sql<{ id: string }>(
    `update jobs
        set status = 'pending',
            run_after = now(),
            last_error = coalesce(last_error, 'requeued after stall')
      where status = 'running'
        and started_at < now() - make_interval(secs => $1::double precision)
      returning id`,
    [stalledAfterSeconds],
  );
  return rows.length;
}

async function markDone(jobId: string): Promise<void> {
  await sql(
    `update jobs set status = 'done', finished_at = now(), last_error = null where id = $1`,
    [jobId],
  );
}

async function markFailure(job: Job, err: unknown): Promise<'failed' | 'pending'> {
  const message = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
  const exhausted = job.attempts >= job.max_attempts;
  await sql(
    `update jobs
        set status = $2,
            last_error = $3,
            finished_at = case when $2 = 'failed' then now() else null end,
            run_after = case when $2 = 'pending'
                             then now() + make_interval(secs => $4::double precision)
                             else run_after end
      where id = $1`,
    [job.id, exhausted ? 'failed' : 'pending', message.slice(0, 2000), backoffSeconds(job.attempts)],
  );
  return exhausted ? 'failed' : 'pending';
}

export async function runJob(job: Job, registry: Registry): Promise<'done' | 'failed' | 'pending'> {
  const startedAt = Date.now();
  const log = logger.child({ jobId: job.id, tenant: job.tenant_id, type: job.type });
  const handler = registry[job.type];

  try {
    if (!handler) throw new Error(`No handler registered for job type '${job.type}'`);
    // Tenant context first: every handler runs with RLS applied.
    await withTenant(job.tenant_id, (db) =>
      handler({ db, job: job as never, log } as never),
    );
    await markDone(job.id);
    logger.info(
      { tenant: job.tenant_id, type: job.type, jobId: job.id, ms: Date.now() - startedAt, outcome: 'done', attempt: job.attempts },
      'job complete',
    );
    return 'done';
  } catch (err) {
    const outcome = await markFailure(job, err);
    logger.error(
      {
        tenant: job.tenant_id,
        type: job.type,
        jobId: job.id,
        ms: Date.now() - startedAt,
        outcome,
        attempt: job.attempts,
        maxAttempts: job.max_attempts,
        err: err instanceof Error ? err.message : String(err),
      },
      outcome === 'failed' ? 'job failed permanently' : 'job failed, will retry',
    );
    return outcome;
  }
}

export interface Worker {
  tick(): Promise<TickResult>;
  start(): void;
  stop(): Promise<void>;
}

export function createWorker(opts: WorkerOptions): Worker {
  const pollMs = opts.pollMs ?? 5000;
  const batchSize = opts.batchSize ?? 5;
  const stalledAfterSeconds = opts.stalledAfterSeconds ?? 600;
  const name = opts.name ?? 'worker';

  let running = false;
  let stopping = false;
  let timer: NodeJS.Timeout | null = null;
  let inFlight: Promise<unknown> = Promise.resolve();

  async function tick(): Promise<TickResult> {
    await requeueStalled(stalledAfterSeconds);
    const jobs = await claimJobs(batchSize, opts.types ? { types: opts.types } : {});
    if (jobs.length === 0) return { claimed: 0, succeeded: 0, failed: 0 };

    const results = await Promise.all(jobs.map((job) => runJob(job, opts.registry)));
    return {
      claimed: jobs.length,
      succeeded: results.filter((r) => r === 'done').length,
      failed: results.filter((r) => r !== 'done').length,
    };
  }

  async function loop(): Promise<void> {
    if (stopping) return;
    try {
      inFlight = tick();
      await inFlight;
    } catch (err) {
      logger.error({ err: err instanceof Error ? err.message : String(err), name }, 'worker tick failed');
    } finally {
      if (!stopping) timer = setTimeout(() => void loop(), pollMs);
    }
  }

  return {
    tick,
    start() {
      if (running) return;
      running = true;
      stopping = false;
      logger.info({ name, pollMs, batchSize }, 'worker started');
      void loop();
    },
    async stop() {
      stopping = true;
      if (timer) clearTimeout(timer);
      timer = null;
      await inFlight.catch(() => {});
      running = false;
      logger.info({ name }, 'worker stopped');
    },
  };
}
