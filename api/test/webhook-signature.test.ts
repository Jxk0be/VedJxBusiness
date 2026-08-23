import { describe, it, expect } from 'vitest';
import { createHmac } from 'node:crypto';
import { verifySignature } from '../src/routes/webhooks.js';

const SECRET = 'whsec_' + Buffer.from('a-test-signing-secret-value').toString('base64');

function sign(id: string, timestamp: string, body: string, secret = SECRET): string {
  const key = Buffer.from(secret.replace(/^whsec_/, ''), 'base64');
  return 'v1,' + createHmac('sha256', key).update(`${id}.${timestamp}.${body}`).digest('base64');
}

const now = () => String(Math.floor(Date.now() / 1000));

describe('resend webhook signatures', () => {
  const body = JSON.stringify({ type: 'email.delivered', data: { email_id: 'abc' } });

  it('accepts a correctly signed request', () => {
    const ts = now();
    const headers = {
      'svix-id': 'msg_1',
      'svix-timestamp': ts,
      'svix-signature': sign('msg_1', ts, body),
    };
    expect(verifySignature(SECRET, headers, body)).toBe(true);
  });

  it('rejects a tampered body', () => {
    const ts = now();
    const headers = {
      'svix-id': 'msg_1',
      'svix-timestamp': ts,
      'svix-signature': sign('msg_1', ts, body),
    };
    const tampered = body.replace('abc', 'xyz');
    expect(verifySignature(SECRET, headers, tampered)).toBe(false);
  });

  it('rejects a signature made with the wrong secret', () => {
    const ts = now();
    const wrong = 'whsec_' + Buffer.from('some-other-secret').toString('base64');
    const headers = {
      'svix-id': 'msg_1',
      'svix-timestamp': ts,
      'svix-signature': sign('msg_1', ts, body, wrong),
    };
    expect(verifySignature(SECRET, headers, body)).toBe(false);
  });

  it('rejects a replayed request older than five minutes', () => {
    const old = String(Math.floor(Date.now() / 1000) - 600);
    const headers = {
      'svix-id': 'msg_1',
      'svix-timestamp': old,
      'svix-signature': sign('msg_1', old, body),
    };
    expect(verifySignature(SECRET, headers, body)).toBe(false);
  });

  it('rejects a request with no signature headers at all', () => {
    expect(verifySignature(SECRET, {}, body)).toBe(false);
  });

  it('accepts when several versioned signatures are present and one matches', () => {
    const ts = now();
    const headers = {
      'svix-id': 'msg_1',
      'svix-timestamp': ts,
      'svix-signature': `v1,bogus ${sign('msg_1', ts, body)}`,
    };
    expect(verifySignature(SECRET, headers, body)).toBe(true);
  });
});
