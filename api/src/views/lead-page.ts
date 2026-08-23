import { escapeHtml, formatLocal, formatMoney } from '@leadline/shared';
import type { Lead } from '@leadline/shared';

/**
 * The page behind a row in the Monday report.
 *
 * Rules it is built to, all of them from how it actually gets used — a phone,
 * one hand, in a truck, on bad signal:
 *   - no password, no login, no session; the signed link is the credential
 *   - no JavaScript; plain form POSTs, so it works with a dead connection and
 *     inside every email client's in-app browser
 *   - marking a lead won is one tap. If it took a form, it would not get done,
 *     and the attributed-revenue number that renews the subscription would
 *     quietly rot
 *   - the job value is asked for *after* the tap, and is optional
 */

export interface LeadPageData {
  lead: Lead;
  businessName: string;
  timezone: string;
  brandColor: string | null;
  /** What we sent the customer, if anything went out. */
  reply: string | null;
  attributedRevenueCents: number;
  attributedJobs: number;
  /** Set right after a successful update, to confirm what just happened. */
  flash?: { kind: 'won' | 'lost' | 'contacted' | 'value'; message: string } | null;
  /** True when we should ask for the job value. */
  askValue?: boolean;
}

const DEFAULT_BRAND = '#0E4C6B';

function safeColor(value: string | null | undefined): string {
  return value && /^#[0-9a-fA-F]{6}$/.test(value) ? value : DEFAULT_BRAND;
}

const STATUS_LABEL: Record<string, string> = {
  new: 'Needs a callback',
  contacted: 'Still working',
  won: 'Won',
  lost: 'Lost',
  spam: 'Marked spam',
};

const URGENCY_LABEL: Record<string, string> = {
  emergency: 'Emergency',
  urgent: 'Urgent',
  routine: 'Routine',
  price_shopping: 'Price shopping',
};

function shell(title: string, brand: string, body: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="robots" content="noindex,nofollow">
<meta name="referrer" content="no-referrer">
<title>${escapeHtml(title)}</title>
<style>
  :root { color-scheme: light; --brand: ${brand}; }
  * { box-sizing: border-box; }
  body {
    margin: 0; background: #F4F6F8; color: #12171B;
    font: 400 16px/1.55 -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif;
    padding: 16px 14px 48px; -webkit-text-size-adjust: 100%;
  }
  .card {
    max-width: 480px; margin: 0 auto; background: #fff;
    border: 1px solid #E4E8EC; border-radius: 10px; overflow: hidden;
  }
  .pad { padding: 18px; }
  .biz { font-size: 13px; color: #6B7680; letter-spacing: .02em; }
  h1 { font-size: 24px; line-height: 1.2; margin: 6px 0 4px; }
  .meta { font-size: 14px; color: #6B7680; }
  .pill {
    display: inline-block; margin-top: 12px; padding: 4px 11px; border-radius: 999px;
    font-size: 13px; font-weight: 600; background: #EEF1F4; color: #54616C;
  }
  .pill.won { background: #E6F3EC; color: #1F6B4A; }
  .pill.lost { background: #F0F1F2; color: #6B7680; }
  .pill.new { background: var(--brand); color: #fff; }
  .flash {
    margin: 0; padding: 14px 18px; background: #E6F3EC; color: #1F6B4A;
    font-weight: 600; font-size: 15px; border-bottom: 1px solid #CFE5D9;
  }
  .section { border-top: 1px solid #E4E8EC; }
  .label {
    font-size: 11px; letter-spacing: .09em; text-transform: uppercase;
    color: #8A97A2; font-weight: 600; margin-bottom: 6px;
  }
  .quote { white-space: pre-wrap; word-break: break-word; font-size: 15px; }
  .contact a { display: block; padding: 13px 18px; text-decoration: none; color: var(--brand); font-weight: 600; border-top: 1px solid #E4E8EC; }
  form { margin: 0; }
  .actions { display: grid; gap: 10px; padding: 18px; }
  button, .btn {
    display: block; width: 100%; padding: 16px 14px; border-radius: 8px; border: 1px solid #CBD3DA;
    background: #fff; color: #12171B; font-size: 17px; font-weight: 600; cursor: pointer;
    font-family: inherit; text-align: center; -webkit-appearance: none;
  }
  button.primary { background: var(--brand); border-color: var(--brand); color: #fff; }
  button:active { transform: translateY(1px); }
  input[type=text] {
    width: 100%; padding: 15px 14px; font-size: 17px; border: 1px solid #CBD3DA;
    border-radius: 8px; font-family: inherit; margin-bottom: 10px;
  }
  .amount { font-size: 30px; font-weight: 700; color: var(--brand); margin-top: 10px; line-height: 1.15; }
  .total { padding: 16px 18px; background: #F4F6F8; border-top: 1px solid #E4E8EC; }
  .total b { display: block; font-size: 26px; color: var(--brand); line-height: 1.2; }
  .foot { max-width: 480px; margin: 14px auto 0; font-size: 12.5px; color: #8A97A2; text-align: center; }
  .err { color: #A32020; font-size: 14px; margin: 0 0 10px; }
</style>
</head>
<body>${body}</body>
</html>`;
}

/** Expired link, unknown lead, tampered token — all end here. */
export function messagePage(title: string, message: string, brand?: string | null): string {
  return shell(
    title,
    safeColor(brand),
    `<div class="card"><div class="pad">
      <h1>${escapeHtml(title)}</h1>
      <p class="meta">${escapeHtml(message)}</p>
    </div></div>`,
  );
}

export function leadPage(data: LeadPageData, actionUrl: string, error?: string): string {
  const brand = safeColor(data.brandColor);
  const lead = data.lead;
  const name = lead.name?.trim() || 'Website enquiry';
  const status = STATUS_LABEL[lead.status] ?? lead.status;
  const urgency = lead.urgency ? URGENCY_LABEL[lead.urgency] ?? lead.urgency : null;
  const arrived = formatLocal(lead.received_at, data.timezone);
  const service = lead.service_type?.trim();

  const metaBits = [service, urgency, arrived].filter(Boolean).map((b) => escapeHtml(String(b)));

  const contact = [
    lead.phone
      ? `<a href="tel:${escapeHtml(lead.phone.replace(/[^\d+]/g, ''))}">Call ${escapeHtml(lead.phone)}</a>`
      : '',
    lead.email ? `<a href="mailto:${escapeHtml(lead.email)}">Email ${escapeHtml(lead.email)}</a>` : '',
  ].join('');

  const actions = data.askValue
    ? `<form method="post" action="${escapeHtml(actionUrl)}">
        <div class="actions">
          <div>
            <div class="label">What was the job worth?</div>
            ${error ? `<p class="err">${escapeHtml(error)}</p>` : ''}
            <input type="text" name="amount" inputmode="decimal" autocomplete="off"
                   placeholder="12,400" aria-label="Job value in dollars">
            <button type="submit" class="primary" name="action" value="value">Save the value</button>
          </div>
          <button type="submit" name="action" value="skip">Skip for now</button>
        </div>
      </form>`
    : `<form method="post" action="${escapeHtml(actionUrl)}">
        <div class="actions">
          <button type="submit" class="primary" name="outcome" value="won">Won it</button>
          <button type="submit" name="outcome" value="contacted">Still working</button>
          <button type="submit" name="outcome" value="lost">Lost it</button>
        </div>
      </form>`;

  const total =
    data.attributedJobs > 0
      ? `<div class="total">
          <div class="label">Booked through your site since signup</div>
          <b>${formatMoney(data.attributedRevenueCents)}</b>
          <span class="meta">across ${data.attributedJobs} job${data.attributedJobs === 1 ? '' : 's'} you marked won</span>
        </div>`
      : '';

  return shell(
    `${name} — ${data.businessName}`,
    brand,
    `<div class="card">
      ${data.flash ? `<p class="flash">${escapeHtml(data.flash.message)}</p>` : ''}
      <div class="pad">
        <div class="biz">${escapeHtml(data.businessName)}</div>
        <h1>${escapeHtml(name)}</h1>
        <div class="meta">${metaBits.join(' &middot; ')}</div>
        <span class="pill ${escapeHtml(lead.status)}">${escapeHtml(status)}</span>
      </div>
      ${contact ? `<div class="contact">${contact}</div>` : ''}
      ${
        lead.message
          ? `<div class="section pad">
              <div class="label">What they wrote</div>
              <div class="quote">${escapeHtml(lead.message)}</div>
            </div>`
          : ''
      }
      ${
        data.reply
          ? `<div class="section pad">
              <div class="label">What we sent back, ${escapeHtml(
                lead.first_response_at ? formatLocal(lead.first_response_at, data.timezone) : 'automatically',
              )}</div>
              <div class="quote">${escapeHtml(data.reply)}</div>
            </div>`
          : ''
      }
      <div class="section">${actions}</div>
      ${total}
    </div>
    <p class="foot">No password needed. This link works for 30 days and only opens this one lead.</p>`,
  );
}

// ---------------------------------------------------------------------------
// The same page, for an estimate the owner sent
// ---------------------------------------------------------------------------

export interface QuotePageData {
  businessName: string;
  timezone: string;
  brandColor: string | null;
  customerName: string | null;
  customerEmail: string | null;
  service: string | null;
  amountCents: number | null;
  daysSince: number;
  sentSteps: number;
  nextAt: Date | null;
  status: string;
  stopped: boolean;
  attributedRevenueCents: number;
  attributedJobs: number;
  flash?: { kind: 'won' | 'lost'; message: string } | null;
}

const QUOTE_STATUS: Record<string, string> = {
  open: 'Waiting on a reply',
  won: 'Won',
  lost: 'Lost',
  expired: 'Expired',
};

/**
 * Marking an estimate won or lost also stops the chase, so this page is the
 * one place the owner can end a sequence without replying to anything.
 */
export function quotePage(data: QuotePageData, actionUrl: string): string {
  const brand = safeColor(data.brandColor);
  const name = data.customerName?.trim() || 'Customer';
  const amount = data.amountCents === null ? null : formatMoney(data.amountCents);
  const decided = data.status === 'won' || data.status === 'lost';

  const chase = data.stopped
    ? 'Follow-ups have stopped.'
    : data.nextAt
      ? `Next nudge ${formatLocal(data.nextAt, data.timezone)}.`
      : 'All three follow-ups have been sent.';

  const meta = [
    data.service?.trim(),
    `sent ${data.daysSince} day${data.daysSince === 1 ? '' : 's'} ago`,
    `${data.sentSteps} of 3 chased`,
  ]
    .filter(Boolean)
    .map((b) => escapeHtml(String(b)));

  const actions = decided
    ? ''
    : `<form method="post" action="${escapeHtml(actionUrl)}">
        <div class="actions">
          <button type="submit" class="primary" name="outcome" value="won">They said yes</button>
          <button type="submit" name="outcome" value="lost">They went elsewhere</button>
        </div>
      </form>`;

  const total =
    data.attributedJobs > 0
      ? `<div class="total">
          <div class="label">Booked through your site since signup</div>
          <b>${formatMoney(data.attributedRevenueCents)}</b>
          <span class="meta">across ${data.attributedJobs} job${data.attributedJobs === 1 ? '' : 's'} you marked won</span>
        </div>`
      : '';

  return shell(
    `${name} — estimate`,
    brand,
    `<div class="card">
      ${data.flash ? `<p class="flash">${escapeHtml(data.flash.message)}</p>` : ''}
      <div class="pad">
        <div class="biz">${escapeHtml(data.businessName)}</div>
        <h1>${escapeHtml(name)}</h1>
        <div class="meta">${meta.join(' &middot; ')}</div>
        ${amount ? `<div class="amount">${escapeHtml(amount)}</div>` : ''}
        <span class="pill ${data.status === 'won' ? 'won' : data.status === 'lost' ? 'lost' : 'new'}">${escapeHtml(QUOTE_STATUS[data.status] ?? data.status)}</span>
      </div>
      ${
        data.customerEmail
          ? `<div class="contact"><a href="mailto:${escapeHtml(data.customerEmail)}">Email ${escapeHtml(data.customerEmail)}</a></div>`
          : ''
      }
      <div class="section pad">
        <div class="label">Chasing</div>
        <div class="quote">${escapeHtml(chase)}</div>
      </div>
      ${actions ? `<div class="section">${actions}</div>` : ''}
      ${total}
    </div>
    <p class="foot">Marking this either way also stops the follow-ups. No password needed.</p>`,
  );
}
