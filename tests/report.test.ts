import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createTestTenant, dropTestTenant } from './helpers.js';
import { withAdmin, withTenant } from '../shared/src/db.js';
import { reportPeriod, gatherWeeklyStats, type WeeklyStats } from '../shared/src/report.js';
import { renderWeeklyReport, headlineSentence, formatDuration } from '../shared/src/report-email.js';
import { isAfterHours } from '../shared/src/hours.js';

const TZ = 'America/New_York';

/** Mon 07:30–17:00, Fri closes at 16:00, Sat morning only, Sunday closed. */
const HOURS = {
  mon: { open: '07:30', close: '17:00' },
  tue: { open: '07:30', close: '17:00' },
  wed: { open: '07:30', close: '17:00' },
  thu: { open: '07:30', close: '17:00' },
  fri: { open: '07:30', close: '16:00' },
  sat: { open: '08:00', close: '12:00' },
  sun: null,
};

// A Wednesday, so "last week" is unambiguous and nowhere near a boundary.
const NOW = new Date('2026-08-19T15:00:00Z');

interface Seed {
  name: string;
  /** Hours after local Monday 00:00 of the reported week. */
  hoursIn: number;
  status: string;
  respondedIn?: number | null;
  service?: string;
  valueCents?: number;
  marked?: boolean;
  weekOffset?: 0 | -1;
}

const SEEDS: Seed[] = [
  // in hours
  { name: 'In hours A', hoursIn: 9, status: 'won', respondedIn: 40, service: 'AC repair', valueCents: 128_000, marked: true },
  { name: 'In hours B', hoursIn: 34.25, status: 'contacted', respondedIn: 60, service: 'Furnace installation' },
  { name: 'In hours C', hoursIn: 62.5, status: 'new', respondedIn: 20, service: 'AC repair' },
  // after hours: Fri 19:40, Sat 21:20, Sun 08:30
  { name: 'After hours A', hoursIn: 115.67, status: 'new', respondedIn: 50, service: 'Ductwork' },
  { name: 'After hours B', hoursIn: 141.33, status: 'contacted', respondedIn: 30, service: 'AC repair' },
  { name: 'After hours C', hoursIn: 152.5, status: 'new', respondedIn: 100, service: 'Furnace repair' },
  // never answered, and spam
  { name: 'Unanswered', hoursIn: 80, status: 'new', respondedIn: null, service: 'Ductwork' },
  { name: 'Spammer', hoursIn: 40, status: 'spam', respondedIn: null, service: 'Unknown' },
  // previous week: two leads, one won but NOT marked by a person
  { name: 'Prev A', hoursIn: 30, status: 'won', respondedIn: 45, weekOffset: -1, valueCents: 999_999 },
  { name: 'Prev B', hoursIn: 57, status: 'lost', respondedIn: 45, weekOffset: -1 },
];

let tenantId: string;
let stats: WeeklyStats;

describe('the weekly report', () => {
  beforeAll(async () => {
    tenantId = (await createTestTenant('report')).id;
    const period = await reportPeriod(TZ, NOW);

    await withAdmin(async (db) => {
      await db.query(
        `insert into business_profiles (tenant_id, timezone, business_hours, owner_emails)
         values ($1, $2, $3::jsonb, $4::jsonb)`,
        [tenantId, TZ, JSON.stringify(HOURS), JSON.stringify(['owner@example.com'])],
      );

      for (const s of SEEDS) {
        const receivedAt = new Date(
          period.periodStart.getTime() +
            ((s.weekOffset === -1 ? -168 : 0) + s.hoursIn) * 3_600_000,
        );
        const respondedAt =
          s.respondedIn == null ? null : new Date(receivedAt.getTime() + s.respondedIn * 1000);
        await db.query(
          `insert into leads (tenant_id, name, message, service_type, status,
                              est_value_cents, received_at, first_response_at,
                              outcome_marked_at, outcome_source)
           values ($1, $2, 'test lead', $3, $4, $5, $6, $7, $8, $9)`,
          [
            tenantId, s.name, s.service ?? 'AC repair', s.status, s.valueCents ?? null,
            receivedAt, respondedAt,
            s.marked ? respondedAt : null,
            s.marked ? 'owner_link' : null,
          ],
        );
      }
    });

    stats = await withTenant(tenantId, (db) =>
      gatherWeeklyStats({
        db,
        tenantId,
        businessName: 'Test HVAC',
        timezone: TZ,
        businessHours: HOURS,
        period,
      }),
    );
  });

  afterAll(async () => {
    await dropTestTenant(tenantId);
  });

  // -------------------------------------------------------------------------
  // Period maths. A UTC cron would mail a Knoxville owner at 2am, so the week
  // boundaries have to be the recipient's own wall clock, DST included.
  // -------------------------------------------------------------------------
  describe('period boundaries', () => {
    it('covers the previous local Monday-to-Monday week', async () => {
      const period = await reportPeriod(TZ, NOW);
      expect(period.weekStart).toBe('2026-08-10');
      expect(period.periodStart.toISOString()).toBe('2026-08-10T04:00:00.000Z');
      expect(period.periodEnd.toISOString()).toBe('2026-08-17T04:00:00.000Z');
      expect(period.prevStart.toISOString()).toBe('2026-08-03T04:00:00.000Z');
      expect(period.prevEnd.toISOString()).toBe('2026-08-10T04:00:00.000Z');
    });

    it('applies the offset at each boundary, so a DST week is 169 hours', async () => {
      // US DST ends Sun 1 Nov 2026: the reported week starts in EDT (-4) and
      // ends in EST (-5), which a naive periodStart + 7 days would get wrong.
      const period = await reportPeriod(TZ, new Date('2026-11-02T15:00:00Z'));
      expect(period.weekStart).toBe('2026-10-26');
      expect(period.periodStart.toISOString()).toBe('2026-10-26T04:00:00.000Z');
      expect(period.periodEnd.toISOString()).toBe('2026-11-02T05:00:00.000Z');

      const hours = (period.periodEnd.getTime() - period.periodStart.getTime()) / 3_600_000;
      expect(hours).toBe(169);
    });

    it('gives a Phoenix tenant a different week than a Knoxville one', async () => {
      const east = await reportPeriod(TZ, NOW);
      const west = await reportPeriod('America/Phoenix', NOW);
      expect(west.weekStart).toBe(east.weekStart);
      expect(west.periodStart.toISOString()).toBe('2026-08-10T07:00:00.000Z');
      expect(west.periodStart.getTime()).toBeGreaterThan(east.periodStart.getTime());
    });
  });

  // -------------------------------------------------------------------------
  // The numbers
  // -------------------------------------------------------------------------
  describe('stats', () => {
    it('counts real leads and keeps spam out of every figure', () => {
      expect(stats.total).toBe(7);
      expect(stats.spam).toBe(1);
      expect(stats.leads.every((l) => l.status !== 'spam')).toBe(true);
    });

    it('counts after-hours arrivals in the tenant timezone', () => {
      expect(stats.afterHours).toBe(3);
      expect(
        stats.leads.filter((l) => l.afterHours).map((l) => l.name).sort(),
      ).toEqual(['After hours A', 'After hours B', 'After hours C']);
    });

    it('takes the median response time over answered leads only', () => {
      // answered: 40, 60, 20, 50, 30, 100 -> sorted 20,30,40,50,60,100 -> 45
      expect(stats.answered).toBe(6);
      expect(stats.medianResponseSeconds).toBe(45);
    });

    it('counts leads nothing has happened to as still waiting', () => {
      expect(stats.awaiting).toBe(4);
    });

    it('breaks down by service, busiest first', () => {
      expect(stats.byService[0]).toEqual({ service: 'AC repair', count: 3 });
      expect(stats.byService.map((s) => s.count).reduce((a, b) => a + b)).toBe(stats.total);
    });

    it('compares against the week before', () => {
      expect(stats.previousTotal).toBe(2);
      expect(stats.weekOverWeek).toBe(5);
    });

    // The renewal argument. A model guess or a stray import must never land in
    // this number, so it is gated on a person having marked the outcome.
    it('attributes revenue only from jobs a person marked won', () => {
      expect(stats.attributedRevenueCents).toBe(128_000);
      expect(stats.attributedJobs).toBe(1);
    });

    it('does not count after-hours when the profile has no hours configured', async () => {
      const period = await reportPeriod(TZ, NOW);
      const blind = await withTenant(tenantId, (db) =>
        gatherWeeklyStats({
          db, tenantId, businessName: 'Test HVAC', timezone: TZ,
          businessHours: {}, period,
        }),
      );
      expect(blind.hoursConfigured).toBe(false);
      expect(blind.afterHours).toBe(0);
    });
  });

  // -------------------------------------------------------------------------
  // The email
  // -------------------------------------------------------------------------
  describe('rendering', () => {
    const opts = { leadUrl: (id: string) => `https://api.example.com/r/${id}` };

    it('leads with the sentence the owner would say', () => {
      expect(headlineSentence(stats)).toBe(
        '7 leads last week, 3 of them after hours, answered in under a minute.',
      );
      expect(formatDuration(45)).toBe('under a minute');
      expect(formatDuration(600)).toBe('10 minutes');
    });

    it('links every lead and nothing else', () => {
      const { html } = renderWeeklyReport(stats, opts);
      for (const lead of stats.leads) expect(html).toContain(`/r/${lead.id}`);
      expect(html.match(/href="https:\/\/api\.example\.com\/r\//g)).toHaveLength(stats.total);
    });

    it('puts the whole story in the subject line', () => {
      const { subject } = renderWeeklyReport(stats, opts);
      expect(subject).toBe('Test HVAC: 7 leads last week, 3 after hours');
    });

    it('escapes a lead name that contains markup', async () => {
      const nasty: WeeklyStats = {
        ...stats,
        leads: [{ ...stats.leads[0]!, name: '<script>alert(1)</script>' }],
      };
      const { html } = renderWeeklyReport(nasty, opts);
      expect(html).not.toContain('<script>alert(1)');
      expect(html).toContain('&lt;script&gt;');
    });

    it('refuses a brand colour that is not a plain hex value', () => {
      const { html } = renderWeeklyReport(stats, {
        ...opts,
        brandColor: 'red;background:url(javascript:alert(1))',
      });
      expect(html).not.toContain('javascript:');
    });

    it('says something true and useful on a zero-lead week', () => {
      const empty: WeeklyStats = {
        ...stats, leads: [], total: 0, afterHours: 0, answered: 0,
        medianResponseSeconds: null, awaiting: 0, byService: [], spam: 0,
      };
      expect(headlineSentence(empty)).toBe('No new leads came through the site last week.');
      const { subject, html, text } = renderWeeklyReport(empty, opts);
      expect(subject).toBe('Test HVAC: no new leads last week');
      expect(html).toContain('Nothing came through the form');
      expect(text).toContain('Nothing came through the form last week.');
    });

    it('nudges toward marking a win when there is no revenue yet', () => {
      const fresh: WeeklyStats = { ...stats, attributedRevenueCents: 0, attributedJobs: 0 };
      const { html, text } = renderWeeklyReport(fresh, opts);
      expect(html).toContain('mark it won');
      expect(text).not.toContain('BOOKED THROUGH YOUR SITE');
    });
  });
});

describe('after-hours classification', () => {
  const wed = (time: string) => new Date(`2026-08-12T${time}:00-04:00`);

  it('is closed before opening, at closing time, and all day Sunday', () => {
    expect(isAfterHours(wed('07:29'), TZ, HOURS)).toBe(true);
    expect(isAfterHours(wed('07:30'), TZ, HOURS)).toBe(false);
    expect(isAfterHours(wed('16:59'), TZ, HOURS)).toBe(false);
    // 17:00 is the close, not the last minute of business.
    expect(isAfterHours(wed('17:00'), TZ, HOURS)).toBe(true);
    expect(isAfterHours(new Date('2026-08-16T10:00:00-04:00'), TZ, HOURS)).toBe(true);
  });

  it('judges the same instant differently in two timezones', () => {
    // 09:00 Eastern is 06:00 in Phoenix — open in one, closed in the other.
    const instant = new Date('2026-08-12T13:00:00Z');
    expect(isAfterHours(instant, TZ, HOURS)).toBe(false);
    expect(isAfterHours(instant, 'America/Phoenix', HOURS)).toBe(true);
  });
});
