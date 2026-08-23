/**
 * Post-model validation.
 *
 * The prompt tells the model not to quote prices or promise appointment times.
 * This checks whether it listened. Prompts are guidance; this is the actual
 * rule — one hallucinated price on a $12,000 install ends the relationship,
 * and possibly the business, so it is enforced in code where it cannot drift.
 */

export interface Violation {
  rule: string;
  detail: string;
  match: string;
}

/** $12, $ 1,200.00, 12 dollars, 1200 USD, €900, £900 */
const CURRENCY = [
  /[$€£]\s?\d[\d,.]*/,
  /\b\d[\d,.]*\s?(?:dollars?|usd|eur|gbp)\b/i,
  /\b(?:usd|eur|gbp)\s?\d[\d,.]*/i,
];

/**
 * 3pm, 3 PM, 15:30, 3:30pm, 8 o'clock.
 *
 * Deliberately blunt: any clock time fails, including a truthful statement of
 * business hours. The reply has no reason to contain one, and "we open at 7:30"
 * is one comma away from "we'll be there at 7:30".
 */
const CLOCK_TIME = [
  /\b\d{1,2}\s?:\s?\d{2}\b/,
  /\b\d{1,2}\s?(?:am|pm)\b/i,
  /\b\d{1,2}\s?o'?clock\b/i,
];

/** Phrases that commit to a slot without naming a time. */
const APPOINTMENT_PROMISE = [
  /\bwe(?:'ll| will)\s+be\s+(?:there|out|over)\s+(?:today|tomorrow|this|on)\b/i,
  /\b(?:scheduled|booked)\s+you\s+(?:in|for)\b/i,
];

function scan(text: string, patterns: RegExp[], rule: string, detail: string): Violation[] {
  const found: Violation[] = [];
  for (const pattern of patterns) {
    const match = pattern.exec(text);
    if (match) found.push({ rule, detail, match: match[0] });
  }
  return found;
}

/**
 * Checks one generated reply. Every string the customer could see goes through
 * here — HTML included, since a price can hide in an attribute or a heading.
 */
export function checkReply(...parts: (string | null | undefined)[]): Violation[] {
  const text = parts.filter(Boolean).join('\n');
  return [
    ...scan(text, CURRENCY, 'no_price', 'The reply names a price or currency amount', ),
    ...scan(text, CLOCK_TIME, 'no_clock_time', 'The reply names a specific time'),
    ...scan(text, APPOINTMENT_PROMISE, 'no_appointment_promise', 'The reply commits to an appointment'),
  ];
}

export function violationSummary(violations: Violation[]): string {
  return violations.map((v) => `${v.rule} (matched "${v.match}")`).join('; ');
}
