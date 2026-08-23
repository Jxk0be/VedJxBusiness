import { describe, it, expect, afterAll } from 'vitest';
import { withAdmin, sql } from '../shared/src/db.js';
import { ownerUsersByEmail, sendLoginLink, resolveSession } from '../shared/src/owner-auth.js';
import { appSessionToken } from '../shared/src/tokens.js';
import { gatherInternalDigest, reportPeriod } from '../shared/src/report.js';
import { renderInternalDigest } from '../shared/src/report-email.js';
import { createTestTenant, dropTestTenant } from './helpers.js';

const created: string[] = [];

afterAll(async () => {
  for (const id of created) await dropTestTenant(id);
});

async function tenantWithOwner(label: string, email: string) {
  const { id } = await createTestTenant(label);
  created.push(id);
  const userId = await withAdmin(async (db) => {
    const { rows } = await db.query<{ id: string }>(
      `insert into owner_users (tenant_id, email, role) values ($1, $2, 'owner') returning id`,
      [id, email],
    );
    return rows[0]!.id;
  });
  return { tenantId: id, userId };
}

describe('who may open the dashboard', () => {
  it('matches an address whatever case it was typed in', async () => {
    const email = `Ray.${Math.random().toString(36).slice(2, 8)}@Example.Test`;
    const { tenantId } = await tenantWithOwner('case', email);

    const found = await ownerUsersByEmail(email.toLowerCase());
    expect(found.map((u) => u.tenantId)).toContain(tenantId);
    expect((await ownerUsersByEmail(email.toUpperCase())).length).toBeGreaterThan(0);
  });

  it('sends nothing at all for an address with no account', async () => {
    const sent: unknown[] = [];
    const result = await sendLoginLink('stranger-nobody@example.test', {
      send: (async (input: unknown) => {
        sent.push(input);
        return { messageId: null, providerMessageId: null, skipped: false };
      }) as never,
    });

    // The endpoint above this still answers 200. The silence is the whole
    // point: a different answer would turn the box into a way to find out
    // which local businesses are clients.
    expect(result.matched).toBe(0);
    expect(sent).toHaveLength(0);
  });

  it('sends one link per business an address has access to', async () => {
    const email = `shared-${Math.random().toString(36).slice(2, 8)}@example.test`;
    const first = await tenantWithOwner('sharedone', email);
    const second = await tenantWithOwner('sharedtwo', email);

    const sent: { tenantId: string; subject: string; text: string }[] = [];
    const result = await sendLoginLink(email, {
      send: (async (input: { tenantId: string; subject: string; text: string }) => {
        sent.push(input);
        return { messageId: 'x', providerMessageId: 'y', skipped: false };
      }) as never,
    });

    expect(result.matched).toBe(2);
    expect(sent.map((s) => s.tenantId).sort()).toEqual(
      [first.tenantId, second.tenantId].sort(),
    );
    // The link lands on the API, which is the only origin that can set the
    // session cookie.
    expect(sent[0]!.text).toContain('/a/');
  });

  it('will not trade a disabled account for a session', async () => {
    const { tenantId, userId } = await tenantWithOwner(
      'disabled',
      `gone-${Math.random().toString(36).slice(2, 8)}@example.test`,
    );
    const token = appSessionToken(tenantId, userId);
    await expect(resolveSession(token)).resolves.toMatchObject({ tenantId });

    await withAdmin((db) =>
      db.query('update owner_users set disabled_at = now() where id = $1', [userId]),
    );
    await expect(resolveSession(token)).rejects.toThrow(/disabled/);
  });
});

describe('the churn signal', () => {
  it('counts a tenant nobody has logged into, and says so in the digest', async () => {
    const { tenantId, userId } = await tenantWithOwner(
      'dormant',
      `dormant-${Math.random().toString(36).slice(2, 8)}@example.test`,
    );

    const period = await reportPeriod('America/New_York');
    const before = await gatherInternalDigest(period);
    const mine = before.tenants.find((t) => t.tenantId === tenantId);
    // Never logged in at all is dormant from day one, which is right: an
    // onboarded client who has not opened it once is the same problem as one
    // who stopped.
    expect(mine?.dormant).toBe(true);
    expect(renderInternalDigest(before).text).toContain('NOBODY HAS LOGGED IN FOR 30 DAYS');

    await withAdmin((db) =>
      db.query('update owner_users set last_login_at = now() where id = $1', [userId]),
    );

    const after = await gatherInternalDigest(period);
    expect(after.tenants.find((t) => t.tenantId === tenantId)?.dormant).toBe(false);

    const [row] = await sql<{ last_login_at: Date }>(
      'select last_login_at from owner_users where id = $1',
      [userId],
    );
    expect(row!.last_login_at).not.toBeNull();
  });
});
