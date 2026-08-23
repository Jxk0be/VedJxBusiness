import { withAdmin, type Db } from './db.js';

/**
 * Job types. Handlers register against these in worker/src/registry.ts;
 * a job whose type has no handler fails loudly rather than sitting pending.
 */
export const JOB_TYPES = [
  'noop',
  'fail_forever',
  'answer_lead',
  'weekly_report',
  'ingest_quote',
  'send_follow_up',
] as const;
export type JobType = (typeof JOB_TYPES)[number];

export interface EnqueueOptions {
  /** Earliest time the worker may claim it. Defaults to now. */
  runAfter?: Date;
  /** Collapses duplicates: a second enqueue with the same key is a no-op
   *  while an earlier one is still pending or running. */
  dedupeKey?: string;
  maxAttempts?: number;
  /** Reuse an open tenant transaction so enqueueing is atomic with its writes. */
  db?: Db;
}

const UNIQUE_VIOLATION = '23505';

export async function enqueue(
  tenantId: string,
  type: JobType | (string & {}),
  payload: Record<string, unknown> = {},
  opts: EnqueueOptions = {},
): Promise<string | null> {
  const run = async (db: Db): Promise<string | null> => {
    try {
      const { rows } = await db.query<{ id: string }>(
        `insert into jobs (tenant_id, type, payload, run_after, dedupe_key, max_attempts)
         values ($1, $2, $3::jsonb, coalesce($4::timestamptz, now()), $5, coalesce($6::int, 5))
         returning id`,
        [
          tenantId,
          type,
          JSON.stringify(payload),
          opts.runAfter ?? null,
          opts.dedupeKey ?? null,
          opts.maxAttempts ?? null,
        ],
      );
      return rows[0]?.id ?? null;
    } catch (err) {
      // Dedupe key collision: an equivalent job is already queued.
      if ((err as { code?: string }).code === UNIQUE_VIOLATION && opts.dedupeKey) return null;
      throw err;
    }
  };

  return opts.db ? run(opts.db) : withAdmin(run);
}

/** Append to the audit trail. Cheap, and every report is built from it. */
export async function recordEvent(
  tenantId: string,
  type: string,
  entityId: string | null,
  meta: Record<string, unknown> = {},
  db?: Db,
): Promise<void> {
  const run = async (client: Db) => {
    await client.query(
      `insert into events (tenant_id, type, entity_id, meta)
       values ($1, $2, $3, $4::jsonb)`,
      [tenantId, type, entityId, JSON.stringify(meta)],
    );
  };
  if (db) await run(db);
  else await withAdmin(run);
}
