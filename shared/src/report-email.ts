import { formatLocal } from './hours.js';
import type { InternalDigest, ReportLead, ReportQuote, WeeklyStats } from './report.js';

/**
 * The Monday email.
 *
 * Written for one reader: an owner-operator opening it on a phone, one-handed,
 * before the first call of the day. So: one column, no sidebar, no chart, the
 * whole point in the first sentence, and every lead a single tappable row.
 *
 * Tables and inline styles because this is email, not a web page — Outlook has
 * no flexbox and Gmail strips <style> blocks. Nothing here loads from the
 * network except an optional logo, so it renders the same with images off.
 */

export interface RenderOptions {
  /** Signed per-lead URL. Injected so this file never needs the signing key. */
  leadUrl: (leadId: string) => string;
  /** Signed per-quote URL. Omit and the estimates block is left out. */
  quoteUrl?: (quoteId: string) => string;
  /**
   * Signed link into the owner dashboard. Omitted when the tenant has no
   * owner_users row to mint one for, in which case the button is left out
   * rather than sending them to a sign-in box from an email they are already
   * reading.
   */
  appUrl?: string | null;
  brandColor?: string | null;
  logoUrl?: string | null;
}

export interface RenderedEmail {
  subject: string;
  html: string;
  text: string;
}

const INK = '#12171B';
const MUTED = '#6B7680';
const HAIRLINE = '#E4E8EC';
const PAPER = '#FFFFFF';
const CANVAS = '#F4F6F8';
const DEFAULT_BRAND = '#0E4C6B';

const FONT =
  "-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif";

const ESCAPES: Record<string, string> = {
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
};

export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (c) => ESCAPES[c]!);
}

/** A brand colour is owner-supplied text; only let a real hex near a style attribute. */
function safeColor(value: string | null | undefined): string {
  return value && /^#[0-9a-fA-F]{6}$/.test(value) ? value : DEFAULT_BRAND;
}

export function formatMoney(cents: number): string {
  return `$${Math.round(cents / 100).toLocaleString('en-US')}`;
}

/**
 * How fast we answered, in the words the owner would use.
 *
 * "Under a minute" is the entire product promise, so it gets said plainly
 * whenever it is true rather than rendered as "0:47".
 */
export function formatDuration(seconds: number): string {
  if (seconds < 60) return 'under a minute';
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} minute${minutes === 1 ? '' : 's'}`;
  const hours = Math.round(seconds / 3600);
  if (hours < 48) return `${hours} hour${hours === 1 ? '' : 's'}`;
  return `${Math.round(seconds / 86_400)} days`;
}

const STATUS_LABEL: Record<string, string> = {
  new: 'Needs you',
  contacted: 'Working',
  won: 'Won',
  lost: 'Lost',
  spam: 'Spam',
};

const URGENCY_LABEL: Record<string, string> = {
  emergency: 'Emergency',
  urgent: 'Urgent',
  routine: 'Routine',
  price_shopping: 'Pricing',
};

const URGENCY_COLOR: Record<string, string> = {
  emergency: '#A32020',
  urgent: '#8A5B00',
  routine: MUTED,
  price_shopping: MUTED,
};

/** The first line of the email, and the only one some people will read. */
export function headlineSentence(stats: WeeklyStats): string {
  if (stats.total === 0) return 'No new leads came through the site last week.';

  const leads = `${stats.total} lead${stats.total === 1 ? '' : 's'} last week`;

  const afterHours = !stats.hoursConfigured
    ? null
    : stats.afterHours === 0
      ? 'all during business hours'
      : stats.afterHours === stats.total
        ? 'every one of them after hours'
        : `${stats.afterHours} of them after hours`;

  const answered =
    stats.medianResponseSeconds === null
      ? null
      : `answered in ${formatDuration(stats.medianResponseSeconds)}`;

  return `${[leads, afterHours, answered].filter(Boolean).join(', ')}.`;
}

function weekLabel(stats: WeeklyStats): string {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: stats.period.timezone,
    month: 'short',
    day: 'numeric',
  });
  const end = new Date(stats.period.periodEnd.getTime() - 86_400_000);
  return `${fmt.format(stats.period.periodStart)} – ${fmt.format(end)}`;
}

function wowPhrase(stats: WeeklyStats): string | null {
  if (stats.previousTotal === 0 && stats.total === 0) return null;
  if (stats.previousTotal === 0) return 'first week with leads';
  const delta = stats.weekOverWeek;
  if (delta === 0) return `same as the week before (${stats.previousTotal})`;
  const direction = delta > 0 ? 'up' : 'down';
  return `${direction} ${Math.abs(delta)} from ${stats.previousTotal} the week before`;
}

// ---------------------------------------------------------------------------
// Weekly owner report
// ---------------------------------------------------------------------------

function leadRowHtml(lead: ReportLead, opts: RenderOptions, timezone: string): string {
  const brand = safeColor(opts.brandColor);
  const name = escapeHtml(lead.name?.trim() || 'Website enquiry');
  const service = escapeHtml(lead.service_type?.trim() || 'Not classified');
  const urgency = lead.urgency ? URGENCY_LABEL[lead.urgency] ?? lead.urgency : null;
  const urgencyColor = lead.urgency ? URGENCY_COLOR[lead.urgency] ?? MUTED : MUTED;
  const status = STATUS_LABEL[lead.status] ?? lead.status;
  const arrived = formatLocal(lead.received_at, timezone);
  const needsYou = lead.status === 'new';

  const meta = [
    `<span style="color:${urgencyColor}">${escapeHtml(urgency ?? 'Lead')}</span>`,
    escapeHtml(service),
    escapeHtml(arrived),
    lead.afterHours ? 'after hours' : null,
    lead.intakeCompleted ? 'details added' : null,
  ]
    .filter(Boolean)
    .join(' &middot; ');

  return `<tr>
  <td style="padding:0;border-bottom:1px solid ${HAIRLINE}">
    <a href="${escapeHtml(opts.leadUrl(lead.id))}"
       style="display:block;padding:14px 18px;text-decoration:none;color:${INK}">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
        <tr>
          <td style="font:600 16px/1.35 ${FONT};color:${INK}">${name}</td>
          <td align="right" style="font:600 12px/1.35 ${FONT};color:${needsYou ? brand : MUTED};white-space:nowrap;padding-left:10px">${escapeHtml(status)}</td>
        </tr>
        <tr>
          <td colspan="2" style="font:400 13px/1.5 ${FONT};color:${MUTED};padding-top:3px">${meta}</td>
        </tr>
      </table>
    </a>
  </td>
</tr>`;
}

function revenueBlockHtml(stats: WeeklyStats, brand: string): string {
  if (stats.attributedJobs === 0) {
    return `<td style="padding:16px 18px;background:${CANVAS};border-radius:4px;font:400 14px/1.5 ${FONT};color:${MUTED}">
      Tap any lead below and mark it won — the value you enter starts the
      running total of work this has brought in.
    </td>`;
  }
  return `<td style="padding:16px 18px;background:${CANVAS};border-radius:4px">
    <div style="font:600 11px/1.4 ${FONT};letter-spacing:.09em;text-transform:uppercase;color:${MUTED}">Booked through your site since signup</div>
    <div style="font:700 32px/1.15 ${FONT};color:${brand};padding-top:4px">${formatMoney(stats.attributedRevenueCents)}</div>
    <div style="font:400 13px/1.5 ${FONT};color:${MUTED};padding-top:2px">
      across ${stats.attributedJobs} job${stats.attributedJobs === 1 ? '' : 's'} you marked won
    </div>
  </td>`;
}

function quoteRowHtml(quote: ReportQuote, opts: RenderOptions, timezone: string): string {
  const brand = safeColor(opts.brandColor);
  const name = escapeHtml(quote.customer_name?.trim() || 'Customer');
  const amount = quote.amount_cents === null ? '' : formatMoney(quote.amount_cents);
  const service = quote.service?.trim() ? escapeHtml(quote.service.trim()) : null;

  const chase = quote.stopped
    ? 'follow-ups stopped'
    : quote.nextAt
      ? `next nudge ${escapeHtml(formatLocal(quote.nextAt, timezone))}`
      : 'all follow-ups sent';

  const meta = [
    `${quote.daysSince} day${quote.daysSince === 1 ? '' : 's'} ago`,
    service,
    `${quote.sentSteps} of 3 chased`,
    chase,
  ]
    .filter(Boolean)
    .join(' &middot; ');

  const href = opts.quoteUrl ? escapeHtml(opts.quoteUrl(quote.id)) : '#';

  return `<tr>
  <td style="padding:0;border-bottom:1px solid ${HAIRLINE}">
    <a href="${href}" style="display:block;padding:14px 18px;text-decoration:none;color:${INK}">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
        <tr>
          <td style="font:600 16px/1.35 ${FONT};color:${INK}">${name}</td>
          <td align="right" style="font:700 16px/1.35 ${FONT};color:${brand};white-space:nowrap;padding-left:10px">${escapeHtml(amount)}</td>
        </tr>
        <tr>
          <td colspan="2" style="font:400 13px/1.5 ${FONT};color:${MUTED};padding-top:3px">${meta}</td>
        </tr>
      </table>
    </a>
  </td>
</tr>`;
}

export function renderWeeklyReport(stats: WeeklyStats, opts: RenderOptions): RenderedEmail {
  const brand = safeColor(opts.brandColor);
  const headline = headlineSentence(stats);
  const wow = wowPhrase(stats);
  const tz = stats.period.timezone;

  const subject =
    stats.total === 0
      ? `${stats.businessName}: no new leads last week`
      : `${stats.businessName}: ${stats.total} lead${stats.total === 1 ? '' : 's'} last week` +
        (stats.afterHours > 0 ? `, ${stats.afterHours} after hours` : '');

  const facts: string[] = [];
  if (stats.awaiting > 0) {
    facts.push(
      `<strong style="color:${INK}">${stats.awaiting} still waiting on you</strong>`,
    );
  }
  if (wow) facts.push(escapeHtml(wow));
  if (stats.spam > 0) {
    facts.push(`${stats.spam} spam submission${stats.spam === 1 ? '' : 's'} filtered out`);
  }
  // The after-hours story, told as a completion rate rather than a raw count:
  // "4 after hours" is the product working, "3 of them filled in their details
  // before you woke up" is the product doing something a person could not.
  if (stats.afterHours > 0 && stats.intakeCompleted > 0) {
    facts.push(
      `${stats.intakeCompleted} of the ${stats.afterHours} after-hours ` +
        `${stats.afterHours === 1 ? 'lead' : 'leads'} filled in their details overnight`,
    );
  } else if (stats.afterHours > 0 && stats.intakeStarted > 0) {
    facts.push(`${stats.intakeStarted} started adding details overnight`);
  }

  const services = stats.byService
    .map(
      (s) =>
        `<tr><td style="font:400 14px/1.9 ${FONT};color:${INK}">${escapeHtml(s.service)}</td>` +
        `<td align="right" style="font:600 14px/1.9 ${FONT};color:${MUTED}">${s.count}</td></tr>`,
    )
    .join('');

  const leadRows = stats.leads.map((lead) => leadRowHtml(lead, opts, tz)).join('\n');

  // Estimates still out with no answer. For an owner-operator this is usually
  // the most valuable thing in the email - one unanswered $8k quote is worth
  // more than the whole week's leads.
  const openQuotes = opts.quoteUrl ? stats.openQuotes : [];
  const openQuoteValue = openQuotes.reduce((n, q) => n + (q.amount_cents ?? 0), 0);
  const quoteBlock =
    openQuotes.length === 0
      ? ''
      : `<tr><td style="padding:24px 18px 6px">
    <div style="font:600 11px/1.4 ${FONT};letter-spacing:.09em;text-transform:uppercase;color:${MUTED}">Estimates waiting on a reply</div>
    <div style="font:400 13px/1.5 ${FONT};color:${MUTED};padding-top:2px">${formatMoney(openQuoteValue)} still out &middot; tap one to mark it won or lost</div>
  </td></tr>
  <tr><td style="padding:0">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border-top:1px solid ${HAIRLINE}">
${openQuotes.map((q) => quoteRowHtml(q, opts, tz)).join('\n')}
    </table>
  </td></tr>`;

  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="light">
<title>${escapeHtml(subject)}</title>
</head>
<body style="margin:0;padding:0;background:${CANVAS};-webkit-text-size-adjust:100%">
<div style="display:none;max-height:0;overflow:hidden;opacity:0">${escapeHtml(headline)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:${CANVAS}">
<tr><td align="center" style="padding:20px 12px 36px">

<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:560px;background:${PAPER};border-radius:6px;border:1px solid ${HAIRLINE}">

  <tr><td style="padding:22px 18px 0">
    ${
      opts.logoUrl
        ? `<img src="${escapeHtml(opts.logoUrl)}" alt="${escapeHtml(stats.businessName)}" height="34" style="height:34px;width:auto;border:0;display:block">`
        : `<div style="font:700 17px/1.3 ${FONT};color:${INK}">${escapeHtml(stats.businessName)}</div>`
    }
    <div style="font:400 12px/1.5 ${FONT};color:${MUTED};padding-top:4px">Your week &middot; ${escapeHtml(weekLabel(stats))}</div>
  </td></tr>

  <tr><td style="padding:18px 18px 0">
    <div style="font:600 21px/1.35 ${FONT};color:${INK}">${escapeHtml(headline)}</div>
    ${
      facts.length > 0
        ? `<div style="font:400 14px/1.6 ${FONT};color:${MUTED};padding-top:8px">${facts.join(' &middot; ')}</div>`
        : ''
    }
  </td></tr>

  <tr><td style="padding:18px 18px 0">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr>
      ${revenueBlockHtml(stats, brand)}
    </tr></table>
  </td></tr>

  ${
    stats.leads.length > 0
      ? `<tr><td style="padding:24px 18px 6px">
    <div style="font:600 11px/1.4 ${FONT};letter-spacing:.09em;text-transform:uppercase;color:${MUTED}">Every lead &middot; tap one to mark it won</div>
  </td></tr>
  <tr><td style="padding:0">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border-top:1px solid ${HAIRLINE}">
${leadRows}
    </table>
  </td></tr>`
      : `<tr><td style="padding:22px 18px">
    <div style="font:400 15px/1.6 ${FONT};color:${MUTED}">
      Nothing came through the form. If that is a surprise, reply to this email and
      I will check the site is still wired up correctly.
    </div>
  </td></tr>`
  }

  ${quoteBlock}

  ${
    services
      ? `<tr><td style="padding:24px 18px 0">
    <div style="font:600 11px/1.4 ${FONT};letter-spacing:.09em;text-transform:uppercase;color:${MUTED};padding-bottom:6px">What they asked for</div>
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">${services}</table>
  </td></tr>`
      : ''
  }

  ${
    opts.appUrl
      ? `<tr><td style="padding:24px 18px 0" align="center">
    <a href="${escapeHtml(opts.appUrl)}"
       style="display:inline-block;background:${brand};color:#fff;text-decoration:none;font:600 15px/1 ${FONT};padding:14px 24px;border-radius:6px">
      Open all your leads
    </a>
    <div style="font:400 12px/1.6 ${FONT};color:${MUTED};padding-top:8px">
      No password. Stays signed in on your phone.
    </div>
  </td></tr>`
      : ''
  }

  <tr><td style="padding:24px 18px 22px">
    <div style="border-top:1px solid ${HAIRLINE};padding-top:14px;font:400 12px/1.6 ${FONT};color:${MUTED}">
      Every lead above got an answer from your address within a minute of arriving.
      Links in this email work for 30 days and need no password. Reply here if
      anything looks wrong.
    </div>
  </td></tr>

</table>
</td></tr>
</table>
</body>
</html>`;

  // --- plain text ---------------------------------------------------------
  const lines: string[] = [
    stats.businessName.toUpperCase(),
    `Your week · ${weekLabel(stats)}`,
    '',
    headline,
  ];
  if (facts.length > 0) {
    const plainFacts: string[] = [];
    if (stats.awaiting > 0) plainFacts.push(`${stats.awaiting} still waiting on you`);
    if (wow) plainFacts.push(wow);
    if (stats.spam > 0) {
      plainFacts.push(`${stats.spam} spam submission${stats.spam === 1 ? '' : 's'} filtered out`);
    }
    if (stats.afterHours > 0 && stats.intakeCompleted > 0) {
      plainFacts.push(
        `${stats.intakeCompleted} of the ${stats.afterHours} after-hours ` +
          `${stats.afterHours === 1 ? 'lead' : 'leads'} filled in their details overnight`,
      );
    }
    lines.push(plainFacts.join(' · '));
  }
  lines.push('');

  if (stats.attributedJobs > 0) {
    lines.push(
      `BOOKED THROUGH YOUR SITE SINCE SIGNUP: ${formatMoney(stats.attributedRevenueCents)}`,
      `across ${stats.attributedJobs} job${stats.attributedJobs === 1 ? '' : 's'} you marked won`,
      '',
    );
  }

  if (stats.leads.length > 0) {
    lines.push('EVERY LEAD — open a link to mark it won, lost or still working', '');
    for (const lead of stats.leads) {
      const bits = [
        lead.urgency ? URGENCY_LABEL[lead.urgency] ?? lead.urgency : 'Lead',
        lead.service_type?.trim() || 'Not classified',
        formatLocal(lead.received_at, tz),
        lead.afterHours ? 'after hours' : null,
      ].filter(Boolean);
      lines.push(
        `${lead.name?.trim() || 'Website enquiry'} — ${STATUS_LABEL[lead.status] ?? lead.status}`,
        `  ${bits.join(' · ')}`,
        `  ${opts.leadUrl(lead.id)}`,
        '',
      );
    }
  } else {
    lines.push('Nothing came through the form last week.', '');
  }

  if (openQuotes.length > 0) {
    lines.push(`ESTIMATES WAITING ON A REPLY - ${formatMoney(openQuoteValue)} still out`, '');
    for (const q of openQuotes) {
      lines.push(
        `${q.customer_name?.trim() || 'Customer'} - ${
          q.amount_cents === null ? 'no total' : formatMoney(q.amount_cents)
        }`,
        `  ${q.daysSince} day${q.daysSince === 1 ? '' : 's'} ago · ${q.sentSteps} of 3 chased`,
        `  ${opts.quoteUrl!(q.id)}`,
        '',
      );
    }
  }

  if (stats.byService.length > 0) {
    lines.push('WHAT THEY ASKED FOR');
    for (const s of stats.byService) lines.push(`  ${s.service}: ${s.count}`);
    lines.push('');
  }

  if (opts.appUrl) {
    lines.push('ALL YOUR LEADS, ON YOUR PHONE', `  ${opts.appUrl}`, '');
  }

  lines.push(
    'Every lead above got an answer from your address within a minute of arriving.',
    'Links work for 30 days and need no password. Reply here if anything looks wrong.',
  );

  return { subject, html, text: lines.join('\n') };
}

// ---------------------------------------------------------------------------
// Internal digest — plain, dense, for one reader who already knows the system
// ---------------------------------------------------------------------------

export function renderInternalDigest(digest: InternalDigest): RenderedEmail {
  const silent = digest.tenants.filter((t) => t.leads === 0);
  const dormant = digest.tenants.filter((t) => t.dormant);
  const failing = digest.tenants.filter((t) => t.failedJobs > 0 || t.bounceRate > 0.02);

  const subject =
    `[LeadLine] Week of ${digest.weekStart} — ${digest.totals.leads} leads across ` +
    `${digest.tenants.length} tenant${digest.tenants.length === 1 ? '' : 's'}` +
    (silent.length > 0 ? `, ${silent.length} silent` : '');

  const pad = (value: string, width: number) => value.padEnd(width).slice(0, width);
  const num = (value: number | string, width: number) => String(value).padStart(width);

  const table = [
    `${pad('tenant', 26)} ${num('lds', 4)} ${num('prev', 5)} ${num('ans', 4)} ${num('blk', 4)} ${num('fail', 5)} ${num('bnc', 6)}  last lead`,
    '-'.repeat(84),
    ...digest.tenants.map((t) =>
      [
        pad(t.slug, 26),
        num(t.leads, 4),
        num(t.previousLeads, 5),
        num(t.answered, 4),
        num(t.blocked, 4),
        num(t.failedJobs, 5),
        num(t.sent === 0 ? '—' : `${(t.bounceRate * 100).toFixed(1)}%`, 6),
        ' ',
        t.lastLeadAt ? t.lastLeadAt.toISOString().slice(0, 16).replace('T', ' ') : 'never',
      ].join(' '),
    ),
  ].join('\n');

  const text = [
    `LeadLine internal digest — week of ${digest.weekStart}`,
    `${digest.periodStart.toISOString().slice(0, 10)} to ${digest.periodEnd.toISOString().slice(0, 10)}`,
    '',
    `Leads:        ${digest.totals.leads} (previous week ${digest.totals.previousLeads})`,
    `Failed jobs:  ${digest.totals.failedJobs}`,
    `Silent:       ${digest.totals.silent} tenant${digest.totals.silent === 1 ? '' : 's'} with zero leads`,
    `Dormant:      ${digest.totals.dormant} not logged into the dashboard in 30 days`,
    '',
    table,
    '',
    silent.length > 0
      ? [
          'ZERO LEADS THIS WEEK — a cancellation forming if it repeats:',
          ...silent.map(
            (t) =>
              `  ${t.name} (${t.slug}) — last lead ` +
              (t.lastLeadAt ? t.lastLeadAt.toISOString().slice(0, 10) : 'never'),
          ),
          '',
        ].join('\n')
      : 'No silent tenants.\n',
    dormant.length > 0
      ? [
          'NOBODY HAS LOGGED IN FOR 30 DAYS:',
          ...dormant.map(
            (t) =>
              `  ${t.name} (${t.slug}) — last login ` +
              (t.lastLoginAt ? t.lastLoginAt.toISOString().slice(0, 10) : 'never'),
          ),
          '  If this stays true, the Monday email is the product and the dashboard',
          '  is a sales prop. That is a fine answer, but know which one it is.',
          '',
        ].join('\n')
      : '',
    failing.length > 0
      ? [
          'NEEDS A LOOK:',
          ...failing.map(
            (t) =>
              `  ${t.slug} — ${t.failedJobs} failed job${t.failedJobs === 1 ? '' : 's'}, ` +
              `${(t.bounceRate * 100).toFixed(1)}% bounce rate over ${t.sent} sends`,
          ),
        ].join('\n')
      : 'No failures or bounce spikes.',
  ].join('\n');

  const html =
    `<div style="font:400 13px/1.55 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;color:${INK}">` +
    `<pre style="margin:0;white-space:pre-wrap;word-break:break-word">${escapeHtml(text)}</pre></div>`;

  return { subject, html, text };
}
