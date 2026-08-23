import type { Db, Job, Logger } from '@leadline/shared';

export interface JobContext<P = Record<string, unknown>> {
  /** Tenant-scoped transaction. RLS is active on this client. */
  db: Db;
  job: Job<P>;
  log: Logger;
}

export type JobHandler<P = Record<string, unknown>> = (ctx: JobContext<P>) => Promise<void>;

/**
 * Every handler must be idempotent. Jobs get replayed: on a crash between the
 * handler committing and the job being marked done, on a manual requeue, and
 * on any retry after a partial failure. Write handlers that can run twice.
 */
export type Registry = Record<string, JobHandler<never>>;

export function buildRegistry(handlers: Record<string, JobHandler<never>>): Registry {
  return handlers;
}
