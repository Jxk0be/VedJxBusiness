import { z } from 'zod';

export const uuidSchema = z.string().uuid();
export const siteKeySchema = z.string().min(16).max(128).regex(/^[a-f0-9]+$/i);

export const businessHoursSchema = z.record(
  z.enum(['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun']),
  z.object({ open: z.string(), close: z.string() }).nullable(),
);

export const businessProfileSchema = z.object({
  services: z.array(z.string()).default([]),
  service_area: z
    .object({
      base: z.string().optional(),
      towns: z.array(z.string()).default([]),
      radius_miles: z.number().positive().optional(),
    })
    .default({ towns: [] }),
  business_hours: businessHoursSchema.default({}),
  timezone: z.string().default('America/New_York'),
  tone_notes: z.string().nullable().default(null),
  faq: z.array(z.object({ q: z.string(), a: z.string() })).default([]),
  emergency_criteria: z.array(z.string()).default([]),
  pricing_language: z.string().nullable().default(null),
  owner_emails: z.array(z.string().email()).default([]),
  ai_replies_enabled: z.boolean().default(true),
});

export type BusinessProfileInput = z.infer<typeof businessProfileSchema>;

/**
 * What the public form endpoint accepts.
 *
 * Deliberately forgiving on shape and strict on size: a real homeowner types
 * a phone number six different ways, and none of them should lose the lead.
 */
export const leadIntakeSchema = z.object({
  siteKey: siteKeySchema,
  name: z.string().trim().max(200).optional(),
  email: z.string().trim().email().max(320).optional(),
  phone: z.string().trim().max(40).optional(),
  message: z.string().trim().max(5000).optional(),
  pageUrl: z.string().trim().max(2000).optional(),
  /** The exact consent sentence shown above the button, stored verbatim. */
  consentText: z.string().trim().max(1000).optional(),
  turnstileToken: z.string().max(4000).optional(),
  /** Honeypot. Real people never fill this; bots fill everything. */
  website: z.string().max(200).optional(),
})
  .refine((v) => Boolean(v.email || v.phone), {
    message: 'Enter an email address or a phone number so we can reach you',
    path: ['email'],
  });

export type LeadIntake = z.infer<typeof leadIntakeSchema>;
