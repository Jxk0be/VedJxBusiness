import { escapeHtml } from '@leadline/shared';

/**
 * The after-hours intake page.
 *
 * Opened on a phone, at night, by someone whose heat has just failed. That
 * single sentence decides everything here:
 *
 *   One question per screen. A ten-field form at 9pm gets abandoned; one
 *   question with a big Next button gets finished.
 *   Every answer saves the moment it is given. A customer who gives up after
 *   three questions has still told us three useful things, and the owner
 *   arrives knowing them.
 *   No JavaScript. Plain form posts, so it works on a bad signal in a
 *   basement, and in whatever in-app browser their mail client uses.
 *   Skippable throughout. Nothing here is worth losing the lead over.
 */

export interface IntakeStep {
  key: string;
  /** Asked as a person would ask it, not as a field label. */
  question: string;
  hint?: string;
  type: 'text' | 'textarea' | 'choice' | 'photos';
  choices?: string[];
  placeholder?: string;
}

/**
 * Ordered by what the owner most needs and what the customer most easily
 * answers. Address first: without it nobody can be sent anywhere.
 */
export const INTAKE_STEPS: IntakeStep[] = [
  {
    key: 'service_address',
    question: 'Where are we coming out to?',
    hint: 'Street and town is plenty.',
    type: 'text',
    placeholder: '1420 Kingston Pike, Knoxville',
  },
  {
    key: 'equipment',
    question: 'What make is the unit, if you can see it?',
    hint: 'Usually on a sticker on the side. A photo of it works too — next question.',
    type: 'text',
    placeholder: 'Carrier, about 12 years old',
  },
  {
    key: 'photos',
    question: 'Can you add a photo or two?',
    hint: 'The unit, the thermostat, or anything leaking. This is what saves a second trip.',
    type: 'photos',
  },
  {
    key: 'intake_notes',
    question: 'What is it doing?',
    hint: 'Whatever you noticed — sounds, smells, when it started.',
    type: 'textarea',
    placeholder: 'Started making a grinding noise this evening, then stopped blowing warm air.',
  },
  {
    key: 'callback_window',
    question: 'When is best to reach you?',
    type: 'choice',
    choices: ['First thing in the morning', 'Late morning', 'Afternoon', 'Any time — just call'],
  },
];

const DEFAULT_BRAND = '#0E4C6B';

function safeColor(value: string | null | undefined): string {
  return value && /^#[0-9a-fA-F]{6}$/.test(value) ? value : DEFAULT_BRAND;
}

export interface IntakePageData {
  businessName: string;
  brandColor: string | null;
  logoUrl: string | null;
  customerName: string | null;
  /** Which question we are on. */
  stepIndex: number;
  /** Answers so far, so a returning customer sees what they already said. */
  answers: Record<string, string>;
  photoCount: number;
  /** Set when the whole thing is finished, or they skipped to the end. */
  done: boolean;
  uploadsEnabled: boolean;
  error?: string | null;
}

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
    font: 400 17px/1.5 -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif;
    padding: 18px 14px 56px; -webkit-text-size-adjust: 100%;
  }
  .card {
    max-width: 460px; margin: 0 auto; background: #fff;
    border: 1px solid #E4E8EC; border-radius: 12px; overflow: hidden;
  }
  .head { padding: 18px 20px 0; }
  .biz { font-size: 13px; color: #6B7680; }
  .logo { height: 30px; width: auto; display: block; border: 0; }
  .bar { display: flex; gap: 4px; padding: 16px 20px 0; }
  .bar i { flex: 1; height: 4px; border-radius: 2px; background: #E4E8EC; }
  .bar i.on { background: var(--brand); }
  .pad { padding: 18px 20px 22px; }
  h1 { font-size: 23px; line-height: 1.25; margin: 4px 0 6px; }
  .hint { font-size: 15px; color: #6B7680; margin: 0 0 16px; }
  label { display: block; }
  input[type=text], textarea {
    width: 100%; padding: 15px 14px; font-size: 17px; border: 1px solid #CBD3DA;
    border-radius: 9px; font-family: inherit; background: #fff; color: inherit;
  }
  textarea { min-height: 130px; resize: vertical; }
  input[type=file] { width: 100%; font-size: 16px; padding: 12px 0; }
  .choices { display: grid; gap: 9px; }
  button {
    display: block; width: 100%; padding: 16px 14px; border-radius: 9px;
    border: 1px solid #CBD3DA; background: #fff; color: #12171B;
    font-size: 17px; font-weight: 600; font-family: inherit; cursor: pointer;
    text-align: center; -webkit-appearance: none;
  }
  button.primary { background: var(--brand); border-color: var(--brand); color: #fff; }
  button:active { transform: translateY(1px); }
  .actions { display: grid; gap: 10px; margin-top: 16px; }
  .skip {
    display: block; text-align: center; margin-top: 14px; font-size: 15px;
    color: #6B7680; background: none; border: 0; width: 100%; padding: 6px;
    text-decoration: underline; cursor: pointer; font-family: inherit;
  }
  .saved { font-size: 14px; color: #1F6B4A; margin: 0 0 14px; }
  .err { font-size: 15px; color: #A32020; margin: 0 0 12px; }
  .done h1 { margin-bottom: 10px; }
  .recap { border-top: 1px solid #E4E8EC; margin-top: 16px; padding-top: 14px; }
  .recap dt { font-size: 12px; letter-spacing: .07em; text-transform: uppercase; color: #8A97A2; }
  .recap dd { margin: 2px 0 12px; font-size: 16px; word-break: break-word; }
  .foot { max-width: 460px; margin: 14px auto 0; font-size: 13px; color: #8A97A2; text-align: center; }
</style>
</head>
<body>${body}</body>
</html>`;
}

function header(data: IntakePageData): string {
  return `<div class="head">
    ${
      data.logoUrl
        ? `<img class="logo" src="${escapeHtml(data.logoUrl)}" alt="${escapeHtml(data.businessName)}">`
        : `<div class="biz">${escapeHtml(data.businessName)}</div>`
    }
  </div>
  <div class="bar">${INTAKE_STEPS.map(
    (_, i) => `<i class="${i <= data.stepIndex ? 'on' : ''}"></i>`,
  ).join('')}</div>`;
}

function field(step: IntakeStep, value: string, uploadsEnabled: boolean): string {
  switch (step.type) {
    case 'textarea':
      return `<textarea name="value" autofocus placeholder="${escapeHtml(
        step.placeholder ?? '',
      )}">${escapeHtml(value)}</textarea>`;
    case 'choice':
      return `<div class="choices">${(step.choices ?? [])
        .map(
          (c) =>
            `<button type="submit" name="value" value="${escapeHtml(c)}">${escapeHtml(c)}</button>`,
        )
        .join('')}</div>`;
    case 'photos':
      return uploadsEnabled
        ? `<input type="file" name="photos" accept="image/*" multiple capture="environment">`
        : `<p class="hint">Photo upload is not switched on for this account yet — skip on to the next question.</p>`;
    default:
      return `<input type="text" name="value" autofocus value="${escapeHtml(
        value,
      )}" placeholder="${escapeHtml(step.placeholder ?? '')}">`;
  }
}

export function intakePage(data: IntakePageData, actionUrl: string): string {
  const brand = safeColor(data.brandColor);

  if (data.done) {
    const filled = INTAKE_STEPS.filter((s) => data.answers[s.key]);
    return shell(
      `Thanks — ${data.businessName}`,
      brand,
      `<div class="card">
        ${header({ ...data, stepIndex: INTAKE_STEPS.length })}
        <div class="pad done">
          <h1>Thanks${data.customerName ? `, ${escapeHtml(data.customerName.split(' ')[0]!)}` : ''}.</h1>
          <p class="hint">That is everything we need. Someone will be in touch, and they will
            have all of this in front of them before they call.</p>
          ${
            filled.length > 0 || data.photoCount > 0
              ? `<dl class="recap">
              ${filled
                .map(
                  (s) =>
                    `<dt>${escapeHtml(s.question)}</dt><dd>${escapeHtml(data.answers[s.key]!)}</dd>`,
                )
                .join('')}
              ${
                data.photoCount > 0
                  ? `<dt>Photos</dt><dd>${data.photoCount} attached</dd>`
                  : ''
              }
            </dl>`
              : ''
          }
        </div>
      </div>
      <p class="foot">You can close this page.</p>`,
    );
  }

  const step = INTAKE_STEPS[data.stepIndex]!;
  const value = data.answers[step.key] ?? '';
  const isLast = data.stepIndex === INTAKE_STEPS.length - 1;

  return shell(
    `${step.question} — ${data.businessName}`,
    brand,
    `<div class="card">
      ${header(data)}
      <div class="pad">
        <h1>${escapeHtml(step.question)}</h1>
        ${step.hint ? `<p class="hint">${escapeHtml(step.hint)}</p>` : ''}
        ${data.error ? `<p class="err">${escapeHtml(data.error)}</p>` : ''}
        <form method="post" action="${escapeHtml(actionUrl)}"${
          step.type === 'photos' ? ' enctype="multipart/form-data"' : ''
        }>
          <input type="hidden" name="step" value="${data.stepIndex}">
          <label>${field(step, value, data.uploadsEnabled)}</label>
          ${
            step.type === 'choice'
              ? ''
              : `<div class="actions">
                  <button type="submit" class="primary" name="action" value="next">${
                    isLast ? 'Done' : 'Next'
                  }</button>
                </div>`
          }
          <button type="submit" class="skip" name="action" value="skip">Skip this</button>
        </form>
      </div>
    </div>
    <p class="foot">Nothing here is required. Answer what you can.</p>`,
  );
}

/** Expired or unrecognised intake link. */
export function intakeMessagePage(title: string, message: string): string {
  return shell(
    title,
    DEFAULT_BRAND,
    `<div class="card"><div class="pad">
      <h1>${escapeHtml(title)}</h1>
      <p class="hint">${escapeHtml(message)}</p>
    </div></div>`,
  );
}
