import Anthropic from '@anthropic-ai/sdk';
import { z } from 'zod';
import { env } from './env.js';
import { logger } from './logger.js';
import type { BusinessProfile, Lead } from './types.js';

let client: Anthropic | null = null;

export class ModelNotConfiguredError extends Error {
  override readonly name = 'ModelNotConfiguredError';
}

export function anthropic(): Anthropic {
  if (!env.ANTHROPIC_API_KEY) {
    throw new ModelNotConfiguredError(
      'ANTHROPIC_API_KEY is not set. Get one at https://console.anthropic.com/settings/keys and add it to .env.',
    );
  }
  client ??= new Anthropic({ apiKey: env.ANTHROPIC_API_KEY });
  return client;
}

/** Exactly what the model must return. Anything else is a parse failure. */
export const leadDraftSchema = z.object({
  service_type: z.string().min(1).max(80),
  urgency: z.enum(['emergency', 'urgent', 'routine', 'price_shopping']),
  est_value_band: z.enum(['low', 'mid', 'high']),
  is_spam: z.boolean(),
  qualifying_question: z.string().max(300),
  reply_html: z.string().min(1).max(8000),
  reply_text: z.string().min(1).max(4000),
});

export type LeadDraft = z.infer<typeof leadDraftSchema>;

export interface AfterHoursContext {
  /** How a person would say it: 'tomorrow morning', 'Monday morning'. */
  when: string | null;
  /** Owner's own words, used verbatim in place of the computed phrase. */
  promise: string | null;
  /** Present when there is an intake page to send them to. */
  intakeUrl: string | null;
}

export function buildSystemPrompt(
  businessName: string,
  profile: BusinessProfile,
  afterHours?: AfterHoursContext | null,
): string {
  const hours = Object.entries(profile.business_hours ?? {})
    .map(([day, h]) => `  ${day}: ${h ? `${h.open}-${h.close}` : 'closed'}`)
    .join('\n');
  const faq = (profile.faq ?? []).map((f) => `  Q: ${f.q}\n  A: ${f.a}`).join('\n');
  const area = profile.service_area ?? {};
  const emergencies = (profile.emergency_criteria ?? []).map((c) => `  - ${c}`).join('\n');

  // The owner's own words win over anything we compute. If they have written
  // "we start calling back at seven", that is a better promise than our guess.
  const whenPhrase =
    afterHours?.promise?.trim() ||
    (afterHours?.when ? `when we open ${afterHours.when}` : 'as soon as we open');

  const intakeLine = afterHours?.intakeUrl
    ? `- Include this link once, on its own line, and invite them to add details\n` +
      `  and photos so whoever comes out arrives ready: ${afterHours.intakeUrl}\n` +
      `  In reply_html make it a plain <a href="..."> with the URL as the text.`
    : '- Do not include any links.';

  const afterHoursBlock = !afterHours
    ? ''
    : `

THIS ONE ARRIVED OUTSIDE BUSINESS HOURS
Nobody is at the office. The customer is sitting up at night with a problem and
knows the difference between a real answer and an automated one, so:
- Say plainly, in the first sentence, that the office is closed right now. Do
  not open with thanks and bury it.
- Say when someone will get back to them: ${whenPhrase}. Use those words. Do
  not invent a different time, do not give a clock time, and never promise
  anyone will call tonight.
- Because no human reads this until then, ask for MORE than the daytime reply
  would: alongside your one qualifying question, invite the details that let
  whoever picks it up arrive ready.
${intakeLine}
- Apologise once, briefly, and not again.
- If this is an emergency by the list above, say so directly and give one safe
  thing they can do meanwhile. Never suggest anything involving opening
  equipment, gas or electrics.`;

  return `You are answering a new enquiry on behalf of ${businessName}, a local service business. You are writing as the business, to a potential customer who just filled in the contact form on their website.

THE BUSINESS
Name: ${businessName}
Services offered: ${(profile.services ?? []).join(', ') || 'not specified'}
Service area: ${(area.towns ?? []).join(', ') || 'not specified'}${area.base ? ` (based in ${area.base})` : ''}
Timezone: ${profile.timezone}
Hours:
${hours || '  not specified'}

HOW THEY WRITE
${profile.tone_notes ?? 'Plain, friendly, professional.'}

THINGS THEY ALREADY ANSWER
${faq || '  none provided'}

PRICING POLICY
${profile.pricing_language ?? 'Never quote or estimate a price.'}

WHAT THIS BUSINESS TREATS AS AN EMERGENCY
${emergencies || '  none specified'}

WRITING THE REPLY
- Write as the business, first person plural ("we"), never "I".
- 60 to 100 words. Shorter is better than longer.
- If the enquiry maps onto one of the FAQ items above, answer it in a sentence.
- Ask exactly one qualifying question — the single most useful thing to know next.
- If their message names a town, confirm it is in the service area. If it is
  clearly outside, say so plainly and kindly.
- Match the tone notes. Sound like a person at this company, not a form letter.${afterHoursBlock}

ABSOLUTE RULES — breaking any of these makes the reply unusable
- Never state, estimate, hint at, or range a price. No numbers with currency.
- Never give a specific time or appointment slot. No clock times at all, not
  even when repeating opening hours.
- Never promise a specific day of arrival. Saying when the office next opens,
  in words rather than numbers, is not an arrival promise and is allowed.
- Never mention a service that is not in the services list above.
- Never invent facts about the business: no years in trade, no certifications,
  no guarantees, no staff names.

CLASSIFYING
Work through urgency in this order and stop at the first match.
1. "emergency" — the enquiry matches anything in the emergency list above.
   Check that list literally, including any temperature it names against any
   temperature the customer mentions. This is the most important call you make:
   an emergency routed as urgent means somebody waits overnight.
2. "price_shopping" — the enquiry is essentially a price question and
   describes no particular job to do. Someone gathering quotes for a real job
   they intend to buy is not price shopping; they are a serious customer, and
   labelling them otherwise tells the owner to care less about the best lead
   of their week.
3. "urgent" — broken but not dangerous, and they want someone soon.
4. "routine" — maintenance, planning ahead, replacing something that still
   works.
- est_value_band: "low" under a service call, "mid" a repair, "high" a full
  system replacement or install.
- is_spam: true for marketing pitches, SEO and lead-gen offers, gibberish, or
  anything not a genuine enquiry from a customer.

OUTPUT
Return one JSON object and nothing else. No prose before or after it, no
markdown fences. Keys, in this order:
{
  "service_type": string,
  "urgency": "emergency" | "urgent" | "routine" | "price_shopping",
  "est_value_band": "low" | "mid" | "high",
  "is_spam": boolean,
  "qualifying_question": string,
  "reply_html": string,
  "reply_text": string
}
reply_html is simple HTML: <p> paragraphs only, no styles, no images${
    afterHours?.intakeUrl
      ? ', and no links except the one link given above'
      : ', no links'
  }.
reply_text is the same message as plain text.`;
}

export function buildUserPrompt(lead: Lead, afterHours?: AfterHoursContext | null): string {
  return [
    afterHours
      ? 'A new enquiry came in through the website contact form, outside business hours.'
      : 'A new enquiry came in through the website contact form.',
    '',
    `Name: ${lead.name ?? '(not given)'}`,
    `Email: ${lead.email ?? '(not given)'}`,
    `Phone: ${lead.phone ?? '(not given)'}`,
    `Page: ${lead.page_url ?? '(not given)'}`,
    '',
    'Their message:',
    lead.message ?? '(no message)',
  ].join('\n');
}

/** Strips a ```json fence if the model adds one despite being told not to. */
export function extractJson(raw: string): string {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(raw);
  const body = (fenced?.[1] ?? raw).trim();
  const start = body.indexOf('{');
  const end = body.lastIndexOf('}');
  return start >= 0 && end > start ? body.slice(start, end + 1) : body;
}

export interface DraftInput {
  businessName: string;
  profile: BusinessProfile;
  lead: Lead;
  /** Present only when the lead arrived outside opening hours. */
  afterHours?: AfterHoursContext | null;
}

/** The real model call. Injected as a dependency so tests never need a key. */
export async function draftLeadReply(input: DraftInput): Promise<LeadDraft> {
  const response = await anthropic().messages.create({
    model: env.ANTHROPIC_MODEL,
    max_tokens: 2000,
    system: buildSystemPrompt(input.businessName, input.profile, input.afterHours),
    messages: [{ role: 'user', content: buildUserPrompt(input.lead, input.afterHours) }],
  });

  const text = response.content
    .filter((block): block is Anthropic.TextBlock => block.type === 'text')
    .map((block) => block.text)
    .join('');

  logger.debug(
    { in: response.usage.input_tokens, out: response.usage.output_tokens },
    'model call complete',
  );

  return leadDraftSchema.parse(JSON.parse(extractJson(text)));
}
