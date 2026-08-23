import type { JobHandler } from '../registry.js';

/** Smoke-test handler: proves the loop claims, runs and completes a job. */
export const noop: JobHandler = async ({ job, log }) => {
  log.debug({ jobId: job.id }, 'noop handler ran');
};

/** Always throws. Used by tests (and by hand) to exercise retry + backoff. */
export const failForever: JobHandler = async () => {
  throw new Error('fail_forever: this handler always throws');
};
