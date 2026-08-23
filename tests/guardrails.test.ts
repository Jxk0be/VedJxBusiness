import { describe, it, expect } from 'vitest';
import { checkReply, violationSummary } from '../shared/src/guardrails.js';

const clean =
  'Thanks for reaching out. We service Farragut and can take a look at that furnace. ' +
  'Is the unit still running at all, or has it stopped completely? We will call you back ' +
  'to sort out a visit.';

describe('reply guardrails', () => {
  it('passes a clean reply', () => {
    expect(checkReply(clean)).toEqual([]);
  });

  it.each([
    ['a dollar figure', 'It will be around $450 for the repair.'],
    ['a spaced dollar figure', 'Roughly $ 1,200 depending on what we find.'],
    ['a written amount', 'That job usually runs about 450 dollars.'],
    ['a USD amount', 'Expect 1200 USD for a system like that.'],
    ['a euro amount', 'That would be €900 fitted.'],
  ])('blocks %s', (_label, text) => {
    const violations = checkReply(text);
    expect(violations.some((v) => v.rule === 'no_price')).toBe(true);
  });

  it.each([
    ['a 12-hour time', 'We can be out at 3pm.'],
    ['a 24-hour time', 'Our technician will arrive at 15:30.'],
    ['a half-hour time', 'How does 3:30pm tomorrow sound?'],
    ["an o'clock time", "We will call you at 8 o'clock."],
    ['opening hours', 'We are open 7:30 to 5 on weekdays.'],
  ])('blocks %s', (_label, text) => {
    const violations = checkReply(text);
    expect(violations.some((v) => v.rule === 'no_clock_time')).toBe(true);
  });

  it.each([
    ["we'll be there today", 'Thanks — we will be there today to take a look.'],
    ['booked you in', 'Great, we have booked you in for a visit.'],
  ])('blocks %s', (_label, text) => {
    const violations = checkReply(text);
    expect(violations.some((v) => v.rule === 'no_appointment_promise')).toBe(true);
  });

  it('checks the HTML body too, where a price can hide in markup', () => {
    const violations = checkReply(clean, '<p>Special offer: $99 call-out</p>');
    expect(violations.some((v) => v.rule === 'no_price')).toBe(true);
  });

  it('reports what matched, so a blocked reply can be diagnosed', () => {
    const summary = violationSummary(checkReply('About $450, we can come at 3pm.'));
    expect(summary).toContain('no_price');
    expect(summary).toContain('no_clock_time');
    expect(summary).toContain('$450');
  });

  it('does not trip on ordinary numbers', () => {
    expect(checkReply('Your unit is 19 years old and about 2200 square feet of house.')).toEqual([]);
  });
});
