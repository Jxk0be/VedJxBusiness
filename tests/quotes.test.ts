import { describe, it, expect, afterAll } from 'vitest';
import { createTestTenant, dropTestTenant } from './helpers.js';
import { withAdmin, withTenant } from '../shared/src/db.js';
import {
  scheduleFollowUps,
  weekdayOf,
  buildReferences,
  replySubject,
  checkStopConditions,
  stopSequence,
} from '../shared/src/quotes.js';
import {
  htmlToText,
  stripQuotedReply,
  normalizeAddress,
  parseAddressList,
  firstValidDate,
  customerRecipients,
} from '../shared/src/inbound.js';
import type { ReceivedEmail } from '../shared/src/inbound.js';

const TZ = 'America/New_York';
const tenants: string[] = [];

afterAll(async () => {
  for (const id of tenants) await dropTestTenant(id);
});

// ---------------------------------------------------------------------------
// When the nudges land
// ---------------------------------------------------------------------------
describe('the follow-up schedule', () => {
  const at = (iso: string) => new Date(iso);

  it('goes out at +3, +7 and +14 days, at 8am in the owner timezone', async () => {
    // Monday 10 Aug 2026, 2pm Eastern.
    const steps = await scheduleFollowUps(at('2026-08-10T18:00:00Z'), TZ);

    expect(steps).toHaveLength(3);
    expect(steps.map((s) => weekdayOf(s.runAt, TZ))).toEqual(['Thu', 'Mon', 'Mon']);
    for (const step of steps) {
      const hour = new Intl.DateTimeFormat('en-US', {
        timeZone: TZ, hour: '2-digit', hourCycle: 'h23',
      }).format(step.runAt);
      expect(hour).toBe('08');
    }
  });

  // A Saturday nudge is read on Monday with sixty other things, or never.
  // Tuesday rather than Monday is deliberate: Monday is the fullest inbox of
  // the week and the worst moment to ask someone to decide on a big number.
  it('never lands on a weekend, and moves to Tuesday when it would', async () => {
    // Wednesday estimate -> +3 is Saturday.
    const fromWed = await scheduleFollowUps(at('2026-08-12T18:00:00Z'), TZ);
    expect(weekdayOf(fromWed[0]!.runAt, TZ)).toBe('Tue');
    expect(fromWed[0]!.movedFrom).toBeInstanceOf(Date);
    expect(weekdayOf(fromWed[0]!.movedFrom!, TZ)).toBe('Sat');

    // Thursday estimate -> +3 is Sunday.
    const fromThu = await scheduleFollowUps(at('2026-08-13T18:00:00Z'), TZ);
    expect(weekdayOf(fromThu[0]!.runAt, TZ)).toBe('Tue');
    expect(weekdayOf(fromThu[0]!.movedFrom!, TZ)).toBe('Sun');
  });

  it('leaves weekday dates exactly where they fall', async () => {
    const steps = await scheduleFollowUps(at('2026-08-10T18:00:00Z'), TZ);
    expect(steps.every((s) => s.movedFrom === undefined)).toBe(true);
  });

  it('never schedules a Saturday or Sunday, whatever day the estimate went out', async () => {
    for (let day = 10; day <= 16; day++) {
      const steps = await scheduleFollowUps(at(`2026-08-${day}T18:00:00Z`), TZ);
      const days = steps.map((s) => weekdayOf(s.runAt, TZ));
      expect(days).not.toContain('Sat');
      expect(days).not.toContain('Sun');
    }
  });

  it('uses the owner timezone, not the server one', async () => {
    const east = await scheduleFollowUps(at('2026-08-10T18:00:00Z'), TZ);
    const west = await scheduleFollowUps(at('2026-08-10T18:00:00Z'), 'America/Phoenix');
    // Same local hour, different instant.
    expect(west[0]!.runAt.getTime()).not.toBe(east[0]!.runAt.getTime());
    expect(west[0]!.runAt.getTime() - east[0]!.runAt.getTime()).toBe(3 * 3_600_000);
  });
});

// ---------------------------------------------------------------------------
// Threading. Without this it reads as a machine emailing a stranger.
// ---------------------------------------------------------------------------
describe('threading the reply', () => {
  it('builds a References chain ending in the original message id', () => {
    expect(
      buildReferences({ thread_references: '<a@x> <b@y>', source_message_id: '<c@z>' }),
    ).toEqual(['<a@x>', '<b@y>', '<c@z>']);
  });

  it('does not repeat a message id already in the chain', () => {
    expect(
      buildReferences({ thread_references: '<a@x> <c@z>', source_message_id: '<c@z>' }),
    ).toEqual(['<a@x>', '<c@z>']);
  });

  it('copes with no chain at all', () => {
    expect(buildReferences({ thread_references: null, source_message_id: '<c@z>' })).toEqual([
      '<c@z>',
    ]);
    expect(buildReferences({ thread_references: null, source_message_id: null })).toEqual([]);
  });

  it('does not stack a second Re: on a subject that has one', () => {
    expect(replySubject('Your estimate')).toBe('Re: Your estimate');
    expect(replySubject('Re: Your estimate')).toBe('Re: Your estimate');
    expect(replySubject('RE: Your estimate')).toBe('RE: Your estimate');
    expect(replySubject(null)).toBe('Re: Your estimate');
  });
});

// ---------------------------------------------------------------------------
// Reading the estimate out of the message
// ---------------------------------------------------------------------------
describe('reading the message', () => {
  it('pulls plain text out of an HTML body', () => {
    const text = htmlToText(
      '<div><p>Total: <strong>$8,450</strong></p><script>bad()</script><p>Thanks</p></div>',
    );
    expect(text).toContain('Total: $8,450');
    expect(text).toContain('Thanks');
    expect(text).not.toContain('bad()');
  });

  // A quoted chain is mostly the customer's own words. Feeding it to the
  // extractor is how you end up quoting the customer's budget back at them.
  it('cuts the quoted reply chain off the bottom', () => {
    const body = [
      'Hi Dana, attached is the estimate for the furnace.',
      '',
      'On Tue, Aug 11, 2026 at 9:02 AM Dana Whitfield wrote:',
      '> What would a new furnace run me? My budget is about $3,000.',
    ].join('\n');

    const stripped = stripQuotedReply(body);
    expect(stripped).toContain('attached is the estimate');
    expect(stripped).not.toContain('3,000');
  });

  it('normalizes addresses for comparison', () => {
    expect(normalizeAddress('Joe Blow <Joe@Example.COM>')).toBe('joe@example.com');
    expect(normalizeAddress('  joe@example.com ')).toBe('joe@example.com');
    expect(normalizeAddress(null)).toBe('');
  });
});

// ---------------------------------------------------------------------------
// Reading a real BCC. Both of these are bugs that reached a live estimate.
// ---------------------------------------------------------------------------
describe('a genuine BCC from Gmail', () => {
  /** Exactly the shape Resend returned for a real Gmail BCC. */
  const real: ReceivedEmail = {
    id: 'real_1',
    created_at: '2026-08-23T00:46:31.724Z',
    from: 'jakeshoffner27@gmail.com',
    // The ENVELOPE recipient on a BCC is us, not the customer.
    to: ['volunteer-heat-air@frontedesk.com'],
    cc: [],
    bcc: ['volunteer-heat-air@frontedesk.com'],
    received_for: ['volunteer-heat-air@frontedesk.com'],
    subject: 'Your furnace estimate',
    text: 'Total $8,450.00',
    html: null,
    message_id: '<CAEX64wL@mail.gmail.com>',
    headers: {
      // Resend hands the date back wrapped in literal quote characters.
      date: '"2026-08-23T00:46:18.000Z"',
      to: '"Jake CS" <jakeshoffner27+customer@gmail.com>',
      from: '"Jake CS" <jakeshoffner27@gmail.com>',
    },
    attachments: [],
  };

  // Reading the envelope alone finds nobody to chase, which sent every real
  // BCC to manual review and scheduled nothing.
  it('finds the customer in the To header, not the envelope', () => {
    expect(customerRecipients(real)).toEqual(['jakeshoffner27+customer@gmail.com']);
  });

  it('never returns our own inbound address as the customer', () => {
    expect(customerRecipients(real)).not.toContain('volunteer-heat-air@frontedesk.com');
  });

  it('falls back to the envelope when there is no To header', () => {
    const noHeaders: ReceivedEmail = {
      ...real,
      to: ['dana@example.com', 'volunteer-heat-air@frontedesk.com'],
      headers: null,
    };
    expect(customerRecipients(noHeaders)).toEqual(['dana@example.com']);
  });

  // A quoted date string produced an Invalid Date, which Postgres rejected as
  // "0NaN-NaN-NaNTNaN:NaN:NaN" and failed the whole ingestion.
  it('parses a quoted header date instead of producing an Invalid Date', () => {
    const d = firstValidDate(real.headers!.date, real.created_at);
    expect(d).toBeInstanceOf(Date);
    expect(Number.isNaN(d!.getTime())).toBe(false);
    expect(d!.toISOString()).toBe('2026-08-23T00:46:18.000Z');
  });

  it('falls back to created_at when the header date is unusable', () => {
    expect(firstValidDate('not a date', real.created_at)!.toISOString()).toBe(
      '2026-08-23T00:46:31.724Z',
    );
    expect(firstValidDate(undefined, null)).toBeNull();
  });

  it('splits address lists without tripping on commas in display names', () => {
    expect(parseAddressList('"Smith, Bob" <bob@x.com>, Jane <jane@y.com>')).toEqual([
      'bob@x.com',
      'jane@y.com',
    ]);
    expect(parseAddressList(null)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Whether the next nudge should still go
// ---------------------------------------------------------------------------
describe('stop conditions', () => {
  async function quoteFixture(opts: { status?: string } = {}) {
    const tenant = await createTestTenant('quotestop');
    tenants.push(tenant.id);

    const quoteId = await withAdmin(async (db) => {
      const { rows } = await db.query<{ id: string }>(
        `insert into quotes (tenant_id, customer_name, customer_email, amount_cents,
                             service, status, sent_at, source_message_id)
         values ($1, 'Dana', 'dana@example.com', 845000, 'Furnace installation',
                 $2, now(), '<orig@mail>')
         returning id`,
        [tenant.id, opts.status ?? 'open'],
      );
      const id = rows[0]!.id;
      for (const step of [1, 2, 3]) {
        await db.query(
          `insert into follow_ups (tenant_id, quote_id, scheduled_for, sequence_step, status)
           values ($1, $2, now() + make_interval(days => $3::int), $3, 'pending')`,
          [tenant.id, id, step],
        );
      }
      return id;
    });

    return { tenantId: tenant.id, quoteId };
  }

  it('lets an untouched quote carry on', async () => {
    const { tenantId, quoteId } = await quoteFixture();
    const check = await withTenant(tenantId, (db) => checkStopConditions(db, quoteId));
    expect(check.stop).toBe(false);
  });

  it('stops once the owner marks it won or lost', async () => {
    for (const [status, reason] of [
      ['won', 'marked_won'],
      ['lost', 'marked_lost'],
    ] as const) {
      const { tenantId, quoteId } = await quoteFixture({ status });
      const check = await withTenant(tenantId, (db) => checkStopConditions(db, quoteId));
      expect(check).toEqual({ stop: true, reason });
    }
  });

  // The one that matters most: the customer answering must silence the rest of
  // the sequence, or the product nags someone who already replied.
  it('stops when the customer replies, and cancels every remaining step', async () => {
    const { tenantId, quoteId } = await quoteFixture();

    await withAdmin((db) =>
      db.query(
        `insert into messages (tenant_id, direction, channel, subject, body, in_reply_to)
         values ($1, 'inbound', 'email', 'Re: Your estimate', 'Looks good, when can you start?',
                 '<orig@mail>')`,
        [tenantId],
      ),
    );

    const check = await withTenant(tenantId, (db) => checkStopConditions(db, quoteId));
    expect(check).toEqual({ stop: true, reason: 'customer_replied' });

    const cancelled = await withTenant(tenantId, (db) =>
      stopSequence(db, quoteId, 'customer_replied'),
    );
    expect(cancelled).toBe(3);

    const [after] = await withTenant(tenantId, async (db) =>
      (
        await db.query<{ pending: number; cancelled: number; stop_reason: string }>(
          `select count(*) filter (where f.status = 'pending')::int   as pending,
                  count(*) filter (where f.status = 'cancelled')::int as cancelled,
                  max(q.stop_reason)                                  as stop_reason
             from follow_ups f join quotes q on q.id = f.quote_id
            where f.quote_id = $1`,
          [quoteId],
        )
      ).rows,
    );
    expect(after!.pending).toBe(0);
    expect(after!.cancelled).toBe(3);
    expect(after!.stop_reason).toBe('customer_replied');
  });

  it('is idempotent: stopping twice keeps the first reason', async () => {
    const { tenantId, quoteId } = await quoteFixture();
    await withTenant(tenantId, (db) => stopSequence(db, quoteId, 'customer_replied'));
    await withTenant(tenantId, (db) => stopSequence(db, quoteId, 'marked_lost'));

    const [row] = await withTenant(tenantId, async (db) =>
      (await db.query<{ stop_reason: string }>(`select stop_reason from quotes where id = $1`, [
        quoteId,
      ])).rows,
    );
    expect(row!.stop_reason).toBe('customer_replied');
  });
});
