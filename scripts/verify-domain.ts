/**
 * Polls Resend until a client's domain verifies, then flips the row so mail
 * can actually go out.
 *
 *   pnpm verify:domain <tenant-slug> [--watch]
 *
 * DNS propagation is usually a minute or two and occasionally an hour. --watch
 * re-checks every 15s for 10 minutes so you can go do something else.
 */
import { sql, withAdmin, resendAdmin, recordEvent, closePool } from '../shared/src/index.js';

interface ResendRecord {
  record: string;
  name: string;
  type: string;
  status?: string;
  value: string;
}

/** Resend reports per-record status; map that onto our three columns. */
function readRecordStatus(records: ResendRecord[]): {
  spf: boolean;
  dkim: boolean;
  dmarc: boolean;
} {
  const ok = (r: ResendRecord) => (r.status ?? '').toLowerCase() === 'verified';
  const isSpf = (r: ResendRecord) =>
    r.record === 'SPF' || (r.type === 'TXT' && r.value.includes('v=spf1')) || r.type === 'MX';
  const isDkim = (r: ResendRecord) => r.record === 'DKIM' || r.name.includes('_domainkey');
  const isDmarc = (r: ResendRecord) => r.name.includes('_dmarc') || r.value.includes('v=DMARC1');

  const spfRecords = records.filter(isSpf);
  const dkimRecords = records.filter(isDkim);
  const dmarcRecords = records.filter(isDmarc);

  return {
    spf: spfRecords.length > 0 && spfRecords.every(ok),
    dkim: dkimRecords.length > 0 && dkimRecords.every(ok),
    // Resend does not always return a DMARC row; treat "present and passing"
    // as the bar and fall back to the domain-level verdict below.
    dmarc: dmarcRecords.length > 0 ? dmarcRecords.every(ok) : false,
  };
}

interface DomainRow {
  id: string;
  tenant_id: string;
  domain: string;
  resend_domain_id: string | null;
}

async function loadDomain(slug: string): Promise<DomainRow> {
  const [row] = await sql<DomainRow>(
    `select d.id, d.tenant_id, d.domain, d.resend_domain_id
       from domains d join tenants t on t.id = d.tenant_id
      where t.slug = $1
      order by d.created_at desc limit 1`,
    [slug],
  );
  if (!row) {
    throw new Error(`No domain registered for tenant "${slug}". Run pnpm onboard:domain first.`);
  }
  if (!row.resend_domain_id) throw new Error(`Domain ${row.domain} has no Resend id.`);
  return row;
}

/**
 * Read Resend's current verdict and mirror it into the domains row.
 *
 * Read-only on purpose. Resend's verify endpoint knocks the domain back to
 * "pending" while it re-checks DNS, so triggering and reading in the same
 * breath always reports pending — the caller triggers, waits, then reads.
 */
async function checkOnce(slug: string): Promise<boolean> {
  const row = await loadDomain(slug);

  const { data, error } = await resendAdmin().domains.get(row.resend_domain_id!);
  if (error) throw new Error(`${error.name}: ${error.message}`);

  const records = (data?.records ?? []) as ResendRecord[];
  const domainStatus = (data?.status ?? 'pending').toLowerCase();
  const parts = readRecordStatus(records);
  const verified = domainStatus === 'verified';
  const dmarcOk = parts.dmarc || verified;

  await withAdmin((db) =>
    db.query(
      `update domains
          set spf_ok = $2, dkim_ok = $3, dmarc_ok = $4,
              status = $5, records = $6::jsonb,
              last_checked_at = now(),
              verified_at = case when $5 = 'verified' then coalesce(verified_at, now()) else null end
        where id = $1`,
      [
        row.id,
        parts.spf || verified,
        parts.dkim || verified,
        dmarcOk,
        verified ? 'verified' : domainStatus === 'failed' ? 'failed' : 'pending',
        JSON.stringify(records),
      ],
    ),
  );

  if (verified) await recordEvent(row.tenant_id, 'domain.verified', row.id, { domain: row.domain });

  const mark = (b: boolean) => (b ? 'pass' : 'pending');
  console.log(
    `${row.domain}  status=${domainStatus}  spf=${mark(parts.spf || verified)} ` +
      `dkim=${mark(parts.dkim || verified)} dmarc=${mark(dmarcOk)}`,
  );

  if (!verified) {
    for (const r of records.filter((r) => (r.status ?? '').toLowerCase() !== 'verified')) {
      console.log(`  still waiting: ${r.type.padEnd(5)} ${r.name}`);
    }
  }

  return verified;
}

/** Ask Resend to re-read DNS. Takes a few seconds to settle. */
async function triggerRecheck(slug: string): Promise<void> {
  const row = await loadDomain(slug);
  await resendAdmin().domains.verify(row.resend_domain_id!);
}

async function main(): Promise<void> {
  const [slug] = process.argv.slice(2);
  if (!slug) {
    console.error('Usage: pnpm verify:domain <tenant-slug> [--watch]');
    process.exit(1);
  }
  const watch = process.argv.includes('--watch');

  // Read before triggering: the domain may already be verified, and a needless
  // verify() call would only knock it back to pending.
  if (await checkOnce(slug)) {
    console.log('\nVerified. This tenant can send mail now.');
    return;
  }

  if (!watch) {
    console.log('\nNot verified yet. Re-run with --watch to poll.');
    return;
  }

  const deadline = Date.now() + 10 * 60_000;
  while (Date.now() < deadline) {
    await triggerRecheck(slug);
    await new Promise((r) => setTimeout(r, 20_000));
    if (await checkOnce(slug)) {
      console.log('\nVerified. This tenant can send mail now.');
      return;
    }
  }
  console.log('\nGave up after 10 minutes. DNS can be slow; re-run when it settles.');
}

main()
  .then(closePool)
  .catch(async (err) => {
    console.error('\n' + (err instanceof Error ? err.message : String(err)));
    await closePool().catch(() => {});
    process.exit(1);
  });
