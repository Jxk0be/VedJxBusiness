import { env } from './env.js';
import { logger } from './logger.js';

/**
 * Reading a message Resend received for us.
 *
 * The `email.received` webhook carries metadata only — no body, no headers, no
 * attachment content. That is a sensible thing for a provider to do (payload
 * size, and bodies are not something to push at an endpoint that might log
 * them) and it shapes this whole phase: the webhook can only tell us *that*
 * something arrived, so fetching the actual estimate is slow work, and slow
 * work is a job.
 *
 * Written against the REST endpoints directly rather than the SDK surface, so
 * an SDK rename cannot silently break ingestion, and so the whole thing stays
 * injectable for tests that must never touch the network.
 */

const API = 'https://api.resend.com';

export interface ReceivedAttachment {
  id: string;
  filename: string | null;
  content_type: string | null;
  content_disposition?: string | null;
  size?: number | null;
  download_url?: string | null;
  expires_at?: string | null;
}

export interface ReceivedEmail {
  id: string;
  /** When Resend took delivery. The trustworthy timestamp. */
  created_at?: string | null;
  from: string | null;
  to: string[];
  cc: string[];
  bcc: string[];
  /** The address the mail was actually delivered to. For a BCC this is us. */
  received_for: string[];
  subject: string | null;
  text: string | null;
  html: string | null;
  message_id: string | null;
  headers: Record<string, string> | null;
  attachments: ReceivedAttachment[];
}

/**
 * Reading received mail needs more than send permission.
 *
 * Resend keys are either "Sending access" or "Full access" and the level
 * cannot be changed after creation. A sending-only key answers
 * `401 restricted_api_key` on GET /emails/receiving/*, so inbound has to use
 * the full-access key — there is no narrower option to reach for.
 *
 * This is a deliberate softening of the phase 02 rule that servers run on a
 * sending-only key: the worker now needs the full-access key to ingest quotes.
 * The API does not, and still does not have it.
 */
function key(): string {
  const k = env.RESEND_ADMIN_API_KEY ?? env.RESEND_API_KEY;
  if (!k) {
    throw new Error(
      'No Resend key set; cannot read received mail. Add RESEND_ADMIN_API_KEY to .env.',
    );
  }
  return k;
}

async function get<T>(path: string): Promise<T> {
  const res = await fetch(`${API}${path}`, {
    headers: { authorization: `Bearer ${key()}`, 'content-type': 'application/json' },
  });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    if (res.status === 401 && body.includes('restricted_api_key')) {
      throw new Error(
        `Resend GET ${path} failed: the key in use is sending-only. Reading received ` +
          'mail needs a full-access key in RESEND_ADMIN_API_KEY ' +
          '(https://resend.com/api-keys, permission "Full access").',
      );
    }
    throw new Error(`Resend GET ${path} failed: ${res.status} ${body}`);
  }
  return (await res.json()) as T;
}

const asArray = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];

/** The full message, body included. */
export async function fetchReceivedEmail(emailId: string): Promise<ReceivedEmail> {
  const raw = await get<Record<string, unknown>>(`/emails/receiving/${emailId}`);
  return {
    id: String(raw.id ?? emailId),
    created_at: (raw.created_at as string) ?? null,
    from: (raw.from as string) ?? null,
    to: asArray(raw.to),
    cc: asArray(raw.cc),
    bcc: asArray(raw.bcc),
    received_for: asArray(raw.received_for),
    subject: (raw.subject as string) ?? null,
    text: (raw.text as string) ?? null,
    html: (raw.html as string) ?? null,
    message_id: (raw.message_id as string) ?? null,
    headers: (raw.headers as Record<string, string>) ?? null,
    attachments: Array.isArray(raw.attachments) ? (raw.attachments as ReceivedAttachment[]) : [],
  };
}

/** Attachment metadata with fresh download URLs. They expire after an hour. */
export async function fetchAttachments(emailId: string): Promise<ReceivedAttachment[]> {
  const raw = await get<{ data?: ReceivedAttachment[] }>(
    `/emails/receiving/${emailId}/attachments`,
  );
  return raw.data ?? [];
}

async function download(url: string): Promise<Buffer> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`attachment download failed: ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

/**
 * Text out of a PDF.
 *
 * `unpdf` is imported lazily so the whole ingestion path still works without
 * it: a missing optional dependency should cost us the attachment text, not
 * the quote. Plenty of estimates are typed straight into the email body.
 */
export async function pdfToText(bytes: Buffer): Promise<string | null> {
  try {
    const { extractText, getDocumentProxy } = (await import('unpdf')) as {
      extractText: (
        doc: unknown,
        opts?: { mergePages?: boolean },
      ) => Promise<{ text: string | string[] }>;
      getDocumentProxy: (data: Uint8Array) => Promise<unknown>;
    };
    const doc = await getDocumentProxy(new Uint8Array(bytes));
    const { text } = await extractText(doc, { mergePages: true });
    return Array.isArray(text) ? text.join('\n') : text;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (/Cannot find (module|package)/i.test(message)) {
      logger.warn(
        'unpdf is not installed, so PDF estimates will be read from the email body only. ' +
          'Install it with: pnpm add unpdf --filter @leadline/shared',
      );
    } else {
      logger.warn({ err: message }, 'could not read text out of a PDF attachment');
    }
    return null;
  }
}

const TAGS = /<(script|style)[\s\S]*?<\/\1>/gi;

/** Good enough to feed a model: strip markup, collapse whitespace. */
export function htmlToText(html: string): string {
  return html
    .replace(TAGS, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|tr|li|h[1-6])>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * A quoted reply chain is mostly the customer's own words, which is exactly
 * what the extractor must not mistake for the estimate. Cut at the usual
 * markers.
 */
export function stripQuotedReply(text: string): string {
  const markers = [
    /^On .+ wrote:$/m,
    /^-{2,}\s*Original Message\s*-{2,}$/im,
    /^_{5,}$/m,
    /^From:\s.+$/m,
    /^>{1,}\s/m,
  ];
  let cut = text.length;
  for (const marker of markers) {
    const m = marker.exec(text);
    if (m && m.index < cut) cut = m.index;
  }
  return text.slice(0, cut).trim();
}

export interface ExtractedBody {
  text: string;
  attachmentNames: string[];
  pdfPages: number;
}

const MAX_CHARS = 24_000;

/**
 * Everything worth showing the model: the owner's own words plus the text of
 * any PDF estimate they attached.
 */
export async function readEmailBody(
  email: ReceivedEmail,
  deps: {
    attachments?: (emailId: string) => Promise<ReceivedAttachment[]>;
    fetchBytes?: (url: string) => Promise<Buffer>;
    pdfText?: (bytes: Buffer) => Promise<string | null>;
  } = {},
): Promise<ExtractedBody> {
  const listAttachments = deps.attachments ?? fetchAttachments;
  const fetchBytes = deps.fetchBytes ?? download;
  const pdfText = deps.pdfText ?? pdfToText;

  const bodyRaw = email.text?.trim() || (email.html ? htmlToText(email.html) : '');
  const parts: string[] = [];
  const body = stripQuotedReply(bodyRaw);
  if (body) parts.push(`EMAIL BODY:\n${body}`);

  const names: string[] = [];
  let pdfPages = 0;

  const pdfs = email.attachments.filter(
    (a) => a.content_type === 'application/pdf' || /\.pdf$/i.test(a.filename ?? ''),
  );

  if (pdfs.length > 0) {
    // The urls on the webhook payload may already have expired; ask for fresh ones.
    let fresh: ReceivedAttachment[] = [];
    try {
      fresh = await listAttachments(email.id);
    } catch (err) {
      logger.warn(
        { err: err instanceof Error ? err.message : String(err) },
        'could not list attachments; falling back to the body alone',
      );
    }

    for (const meta of pdfs) {
      const url = fresh.find((f) => f.id === meta.id)?.download_url ?? meta.download_url;
      if (!url) continue;
      names.push(meta.filename ?? 'attachment.pdf');
      try {
        const text = await pdfText(await fetchBytes(url));
        if (text && text.trim()) {
          pdfPages++;
          parts.push(`ATTACHMENT (${meta.filename ?? 'estimate.pdf'}):\n${text.trim()}`);
        }
      } catch (err) {
        logger.warn(
          { err: err instanceof Error ? err.message : String(err), file: meta.filename },
          'could not read an attachment',
        );
      }
    }
  }

  return {
    text: parts.join('\n\n').slice(0, MAX_CHARS),
    attachmentNames: names,
    pdfPages,
  };
}

/** "Joe Blow <joe@x.com>" -> "joe@x.com". Case-folded for comparison. */
export function normalizeAddress(value: string | null | undefined): string {
  if (!value) return '';
  const angled = /<([^>]+)>/.exec(value);
  return (angled?.[1] ?? value).trim().toLowerCase();
}

/**
 * Header values arrive quoted more often than you would like — Resend hands
 * back `date` as `"2026-08-23T00:46:18.000Z"`, quote characters and all, which
 * `new Date()` rejects outright.
 */
function unquote(value: string): string {
  const trimmed = value.trim();
  return trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length > 1
    ? trimmed.slice(1, -1).trim()
    : trimmed;
}

/** A date from any of these, or null. Never an Invalid Date. */
export function firstValidDate(...candidates: (string | null | undefined)[]): Date | null {
  for (const candidate of candidates) {
    if (!candidate) continue;
    const parsed = new Date(unquote(candidate));
    if (!Number.isNaN(parsed.getTime())) return parsed;
  }
  return null;
}

/**
 * Addresses out of an address-list header.
 *
 * `"Jake CS" <a@b.com>, Someone <c@d.com>` -> ['a@b.com', 'c@d.com'].
 * Splitting on commas outside angle brackets and quotes, because display names
 * routinely contain commas ("Smith, Bob").
 */
export function parseAddressList(value: string | null | undefined): string[] {
  if (!value) return [];
  const parts: string[] = [];
  let current = '';
  let inQuotes = false;
  let inAngle = false;

  for (const ch of unquote(value)) {
    if (ch === '"') inQuotes = !inQuotes;
    else if (ch === '<') inAngle = true;
    else if (ch === '>') inAngle = false;

    if (ch === ',' && !inQuotes && !inAngle) {
      parts.push(current);
      current = '';
    } else {
      current += ch;
    }
  }
  parts.push(current);

  return parts.map((p) => normalizeAddress(p)).filter(Boolean);
}

/**
 * Who the owner actually sent the estimate to.
 *
 * This is the whole BCC problem in one function. Resend reports `to` as the
 * *envelope* recipient, which on a BCC is us — the customer appears only in
 * the To: header. Reading the envelope alone finds nobody to follow up with
 * and sends every genuine BCC to manual review.
 */
export function customerRecipients(email: ReceivedEmail): string[] {
  const ours = new Set([
    ...email.received_for.map(normalizeAddress),
    ...email.bcc.map(normalizeAddress),
  ]);

  const headers = email.headers ?? {};
  const fromHeaders = [
    ...parseAddressList(headers.to),
    ...parseAddressList(headers.cc),
  ];
  const fromEnvelope = [...email.to, ...email.cc].map(normalizeAddress);

  const seen = new Set<string>();
  return [...fromHeaders, ...fromEnvelope].filter(
    (a) => a && !ours.has(a) && !seen.has(a) && seen.add(a) !== undefined,
  );
}
