/**
 * Registers a client's sending domain with Resend and prints the exact DNS
 * records to add.
 *
 *   pnpm onboard:domain <tenant-slug> <domain>
 *
 * You already control their DNS because you built their site, so this is ten
 * minutes of work for you and a wall for anyone trying to onboard them from a
 * call center in another state.
 */
import { sql, withAdmin, resendAdmin, closePool } from '../shared/src/index.js';

interface ResendRecord {
  record: string;
  name: string;
  type: string;
  ttl?: string;
  status?: string;
  value: string;
  priority?: number;
}

function usage(): never {
  console.error('Usage: pnpm onboard:domain <tenant-slug> <domain>');
  process.exit(1);
}

function printRecords(domain: string, records: ResendRecord[]): void {
  console.log('\nAdd these DNS records to ' + domain + ':\n');
  const rows = records.map((r) => ({
    TYPE: r.type,
    NAME: r.name,
    VALUE: r.value,
    PRIORITY: r.priority == null ? '' : String(r.priority),
  }));
  const widths = {
    TYPE: Math.max(4, ...rows.map((r) => r.TYPE.length)),
    NAME: Math.max(4, ...rows.map((r) => r.NAME.length)),
    PRIORITY: Math.max(8, ...rows.map((r) => r.PRIORITY.length)),
  };
  const line = (t: string, n: string, v: string, p: string) =>
    `  ${t.padEnd(widths.TYPE)}  ${n.padEnd(widths.NAME)}  ${p.padEnd(widths.PRIORITY)}  ${v}`;
  console.log(line('TYPE', 'NAME', 'VALUE', 'PRIORITY'));
  console.log('  ' + '-'.repeat(widths.TYPE + widths.NAME + widths.PRIORITY + 60));
  for (const r of rows) console.log(line(r.TYPE, r.NAME, r.VALUE, r.PRIORITY));
}

async function main(): Promise<void> {
  const [slug, domain] = process.argv.slice(2);
  if (!slug || !domain) usage();
  if (!/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(domain)) {
    console.error(`"${domain}" does not look like a domain.`);
    process.exit(1);
  }

  const [tenant] = await sql<{ id: string; name: string }>(
    'select id, name from tenants where slug = $1',
    [slug],
  );
  if (!tenant) {
    console.error(`No tenant with slug "${slug}".`);
    process.exit(1);
  }

  const [existing] = await sql<{ id: string; resend_domain_id: string | null; status: string }>(
    'select id, resend_domain_id, status from domains where tenant_id = $1 and lower(domain) = lower($2)',
    [tenant.id, domain],
  );

  let resendDomainId = existing?.resend_domain_id ?? null;
  let records: ResendRecord[] = [];

  if (resendDomainId) {
    console.log(`Domain already registered with Resend (${resendDomainId}). Re-reading records.`);
    const { data, error } = await resendAdmin().domains.get(resendDomainId);
    if (error) throw new Error(`${error.name}: ${error.message}`);
    records = (data?.records ?? []) as ResendRecord[];
  } else {
    const { data, error } = await resendAdmin().domains.create({ name: domain });
    if (error) throw new Error(`${error.name}: ${error.message}`);
    resendDomainId = data?.id ?? null;
    records = (data?.records ?? []) as ResendRecord[];
    console.log(`Registered ${domain} with Resend (${resendDomainId}).`);
  }

  await withAdmin((db) =>
    db.query(
      `insert into domains (tenant_id, domain, resend_domain_id, records, status)
       values ($1, $2, $3, $4::jsonb, 'pending')
       on conflict (tenant_id, domain) do update
         set resend_domain_id = excluded.resend_domain_id,
             records = excluded.records`,
      [tenant.id, domain, resendDomainId, JSON.stringify(records)],
    ),
  );

  printRecords(domain, records);

  console.log(`
Also add a DMARC record if they do not have one:

  TYPE  NAME              VALUE
  TXT   _dmarc            v=DMARC1; p=none; rua=mailto:dmarc@${domain}

Start at p=none so nothing of theirs breaks. Tighten to p=quarantine once
you have watched reports for a couple of weeks.

Then run:  pnpm verify:domain ${slug}
`);
}

main()
  .then(closePool)
  .catch(async (err) => {
    const message = err instanceof Error ? err.message : String(err);
    if (message.includes('restricted_api_key') || message.includes('restricted to only send')) {
      console.error(
        `\nThis Resend key can only send email, not manage domains.
Resend cannot change a key's permission after it is created, so make a new one:
  https://resend.com/api-keys -> Create API Key -> Permission: Full access
Then add it to .env as RESEND_ADMIN_API_KEY (keep the sending key as RESEND_API_KEY).`,
      );
      await closePool().catch(() => {});
      process.exit(1);
    }
    console.error('\n' + message);
    await closePool().catch(() => {});
    process.exit(1);
  });
