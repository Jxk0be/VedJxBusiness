import { env, logger, closePool, warnIfLinksAreLocal } from '@leadline/shared';
import { createWorker } from './runner.js';
import { buildRegistry } from './registry.js';
import { noop, failForever } from './handlers/noop.js';
import { answerLead } from './handlers/answer-lead.js';
import { weeklyReport } from './handlers/weekly-report.js';
import { ingestQuote } from './handlers/ingest-quote.js';
import { sendFollowUp } from './handlers/send-follow-up.js';
import { createReportScheduler } from './scheduler.js';

// Every customer-facing link in outgoing mail is built from PUBLIC_API_URL,
// and this is the process that sends them.
warnIfLinksAreLocal((message) => logger.warn(message));

const registry = buildRegistry({
  noop,
  fail_forever: failForever,
  answer_lead: answerLead as never,
  weekly_report: weeklyReport as never,
  ingest_quote: ingestQuote as never,
  send_follow_up: sendFollowUp as never,
});

const worker = createWorker({
  registry,
  pollMs: env.WORKER_POLL_MS,
  batchSize: env.WORKER_BATCH_SIZE,
  name: `worker-${process.pid}`,
});

worker.start();

// Monday 7am in each tenant's own timezone. Lives in the worker process rather
// than a crontab so a machine that was down all morning still sends the report
// when it comes back, instead of silently skipping the week.
const scheduler = createReportScheduler();
if (env.REPORTS_ENABLED) scheduler.start();
else logger.warn('REPORTS_ENABLED=false — weekly reports will not be scheduled');

let shuttingDown = false;
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal }, 'shutting down worker');
    void Promise.all([worker.stop(), scheduler.stop()])
      .then(closePool)
      .then(() => process.exit(0))
      .catch(() => process.exit(1));
  });
}
