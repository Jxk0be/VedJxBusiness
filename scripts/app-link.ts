/**
 * Prints a magic link into the owner dashboard, without sending any mail.
 *
 *   pnpm app:link                        the seed tenant's first owner
 *   pnpm app:link volunteer-heat-air     a particular client
 *   pnpm app:link volunteer-heat-air ray@theirdomain.com
 *
 * The real path is the "email me a link" box, which goes through Resend and
 * needs a verified sending domain. That is the wrong loop to be in while
 * developing — this mints the same token locally and puts it on your terminal.
 */
import { sql, closePool } from '../shared/src/index.js';
import { appLoginUrl } from '../shared/src/tokens.js';

interface Row {
  id: string;
  tenant_id: string;
  email: string;
  role: string;
  slug: string;
  name: string;
  disabled_at: Date | null;
}

async function main(): Promise<void> {
  const [slug, email] = process.argv.slice(2);

  const rows = await sql<Row>(
    `select u.id, u.tenant_id, u.email, u.role, u.disabled_at, t.slug, t.name
       from owner_users u
       join tenants t on t.id = u.tenant_id
      where ($1::text is null or t.slug = $1)
        and ($2::text is null or lower(u.email) = lower($2))
      order by t.created_at, u.created_at`,
    [slug ?? null, email ?? null],
  );

  if (rows.length === 0) {
    console.error(
      slug
        ? `No dashboard user for "${slug}"${email ? ` / ${email}` : ''}.\n` +
          `Add one:\n  insert into owner_users (tenant_id, email, role)\n` +
          `  select id, 'ray@theirdomain.com', 'owner' from tenants where slug = '${slug}';`
        : 'No dashboard users at all. Run pnpm seed, or onboard a client.',
    );
    process.exit(1);
  }

  for (const row of rows) {
    console.log(`\n${row.name} — ${row.email} (${row.role})`);
    if (row.disabled_at) {
      console.log('  DISABLED — this link will be refused at the door.');
    }
    console.log(`  ${appLoginUrl(row.tenant_id, row.id)}`);
  }

  console.log(`
Open it in a browser. It sets the session cookie on the API and redirects to
APP_URL, so the app has to be running:  pnpm dev

The link is good for 24 hours. The session it hands out lasts 90 days.
`);
}

main()
  .then(closePool)
  .catch(async (err) => {
    console.error('\n' + (err instanceof Error ? err.message : String(err)));
    await closePool().catch(() => {});
    process.exit(1);
  });
