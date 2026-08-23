/**
 * Minifies the embed snippet. The guide's budget is 4KB minified, because this
 * loads on every page of every client's site.
 *
 *   pnpm build:snippet
 */
import { build } from 'esbuild';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const src = path.resolve(here, '../api/public/f.js');
const out = path.resolve(here, '../api/public/f.min.js');
const BUDGET_BYTES = 4096;

await build({
  entryPoints: [src],
  outfile: out,
  minify: true,
  target: ['es2017'],
  legalComments: 'none',
  bundle: false,
});

const [{ size: rawSize }, minified] = await Promise.all([stat(src), readFile(out, 'utf8')]);
const minSize = Buffer.byteLength(minified, 'utf8');
const gzipped = (await import('node:zlib')).gzipSync(Buffer.from(minified)).length;

console.log(`  source     ${rawSize} bytes`);
console.log(`  minified   ${minSize} bytes  (budget ${BUDGET_BYTES})`);
console.log(`  gzipped    ${gzipped} bytes`);

if (minSize > BUDGET_BYTES) {
  console.error(`\nOver budget by ${minSize - BUDGET_BYTES} bytes.`);
  process.exit(1);
}
console.log('\nWithin budget.');
