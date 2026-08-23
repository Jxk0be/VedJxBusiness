#!/usr/bin/env node
/**
 * The other command: everything that has to be true before `pnpm dev` works.
 *
 *   pnpm bootstrap            install, .env, secrets, migrations, seed tenant
 *   pnpm bootstrap --reset    ...after dropping and re-applying the schema
 *   pnpm bootstrap --check    report only, change nothing
 *
 * Safe to run repeatedly. Every step checks whether it is already done and
 * says so rather than redoing it — the point is that when something is off,
 * running this is always a reasonable first move.
 */
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const COLOR = process.stdout.isTTY && !process.env.NO_COLOR;
const CODES = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  red: '\x1b[31m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  cyan: '\x1b[36m',
  grey: '\x1b[90m',
};
const c = (name, text) => (COLOR ? `${CODES[name]}${text}${CODES.reset}` : String(text));
const say = (text = '') => process.stdout.write(`${text}\n`);
const step = (text) => say(`\n${c('bold', '▸')} ${c('bold', text)}`);
const ok = (text) => say(`  ${c('green', '✓')} ${text}`);
const skip = (text) => say(`  ${c('grey', '·')} ${c('grey', text)}`);
const warn = (text) => say(`  ${c('yellow', '!')} ${text}`);
const bad = (text) => say(`  ${c('red', '✗')} ${text}`);

const args = process.argv.slice(2);
const checkOnly = args.includes('--check');
const reset = args.includes('--reset');

function sh(command, argv, { optional = false } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, argv, { cwd: root, stdio: 'inherit', env: process.env });
    child.on('error', (err) =>
      optional ? resolve(1) : reject(new Error(`${command}: ${err.message}`)),
    );
    child.on('exit', (code) => {
      if (code === 0 || optional) return resolve(code ?? 1);
      reject(new Error(`${command} ${argv.join(' ')} exited with ${code}`));
    });
  });
}

/** Whichever manager actually installed this tree. Survives the npm move. */
function packageManager() {
  if (fs.existsSync(path.join(root, 'pnpm-lock.yaml'))) return 'pnpm';
  if (fs.existsSync(path.join(root, 'yarn.lock'))) return 'yarn';
  return 'npm';
}

function parseEnvFile(file) {
  const out = {};
  if (!fs.existsSync(file)) return out;
  for (const raw of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const value = line.slice(eq + 1).trim();
    if (value !== '') out[line.slice(0, eq).trim()] = value;
  }
  return out;
}

/** Append a key, or fill in one that is present but blank. */
function setEnvKey(file, key, value) {
  const text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  const line = `${key}=${value}`;
  const blank = new RegExp(`^${key}=\\s*$`, 'm');
  if (blank.test(text)) {
    fs.writeFileSync(file, text.replace(blank, line));
    return;
  }
  const joined = text.endsWith('\n') || text === '' ? text : `${text}\n`;
  fs.writeFileSync(file, `${joined}${line}\n`);
}

const secret = (bytes) => crypto.randomBytes(bytes).toString('hex');

async function main() {
  say(`${c('bold', 'LeadLine bootstrap')}${checkOnly ? c('grey', '  (check only)') : ''}`);

  // --- 1. platform ---------------------------------------------------------
  step('Platform');
  const code = await sh(process.execPath, [path.join(root, 'scripts', 'preflight.cjs')], {
    optional: true,
  });
  if (code !== 0) process.exit(code);
  ok(`node ${process.version} on ${process.platform}`);

  // --- 2. dependencies -----------------------------------------------------
  const pm = packageManager();
  step(`Dependencies (${pm})`);
  if (fs.existsSync(path.join(root, 'node_modules', '.bin'))) {
    skip('node_modules is present — delete it and re-run if deps changed');
  } else if (checkOnly) {
    bad('node_modules is missing');
  } else {
    await sh(pm, ['install']);
    ok('installed');
  }

  // --- 3. .env -------------------------------------------------------------
  step('Configuration');
  const envPath = path.join(root, '.env');
  const examplePath = path.join(root, '.env.example');
  if (!fs.existsSync(envPath)) {
    if (checkOnly) {
      bad('.env is missing');
    } else {
      fs.copyFileSync(examplePath, envPath);
      ok('created .env from .env.example');
    }
  } else {
    skip('.env exists');
  }

  let env = parseEnvFile(envPath);

  // Two secrets have no default on purpose, and generating them by hand means
  // pasting a node -e one-liner out of a comment. Do it here instead.
  for (const [key, bytes, why] of [
    ['LEAD_LINK_SECRET', 32, 'signs the passwordless links in the Monday report'],
    ['ADMIN_TOKEN', 24, 'the bearer token for /admin and the ops dashboard'],
  ]) {
    if (env[key]) {
      skip(`${key} is set`);
    } else if (checkOnly) {
      warn(`${key} is unset — ${why}`);
    } else {
      setEnvKey(envPath, key, secret(bytes));
      ok(`generated ${key} — ${why}`);
    }
  }
  env = parseEnvFile(envPath);

  if (!env.DATABASE_URL) {
    bad('DATABASE_URL is not set. Nothing below can run.');
    say(`\n  Supabase → Project Settings → Database → ${c('bold', 'Session pooler')} (port 5432).`);
    say(`  The transaction pooler on 6543 cannot ${c('bold', 'SET LOCAL ROLE')}, which is what`);
    say('  tenant isolation is built on. Put it in .env and run this again.\n');
    process.exit(1);
  }
  if (/:6543\//.test(env.DATABASE_URL)) {
    warn('DATABASE_URL is on 6543 (transaction pooler) — tenant isolation will not work.');
  } else {
    ok('DATABASE_URL is set');
  }

  const optional = [
    ['ANTHROPIC_API_KEY', 'the model — without it leads are captured but never answered'],
    ['RESEND_API_KEY', 'sending mail'],
    ['DEV_TEST_EMAIL', 'where dev and seed mail goes'],
    ['INTERNAL_ALERT_EMAIL', 'your own digest and bounce alerts'],
    ['NGROK_DOMAIN', 'the reserved tunnel domain used by `pnpm dev`'],
  ];
  for (const [key, why] of optional) {
    if (env[key]) ok(`${key} is set`);
    else warn(`${key} is unset — ${why}`);
  }

  if (checkOnly) {
    say(`\n${c('grey', 'Check only — nothing was changed.')}\n`);
    return;
  }

  // --- 4. schema -----------------------------------------------------------
  step(reset ? 'Database (resetting)' : 'Database');
  // Go through the package manager so binary resolution stays its problem.
  await sh(pm, ['run', reset ? 'db:reset' : 'db:push', ...(reset ? ['--', '--yes'] : [])]);
  ok(reset ? 'schema dropped and re-applied' : 'migrations applied');

  // --- 5. seed -------------------------------------------------------------
  step('Seed tenant');
  await sh(pm, ['run', 'seed']);

  // --- done ----------------------------------------------------------------
  say(`\n${c('green', 'Ready.')}  ${c('bold', `${pm} run dev`)} starts everything:\n`);
  say(`  ${c('grey', 'api')}        http://localhost:${env.PORT ?? 3000}`);
  say(`  ${c('grey', 'owner app')}  http://localhost:5174`);
  say(`  ${c('grey', 'ops dash')}   http://localhost:5173`);
  say(`  ${c('grey', 'demo site')}  http://localhost:8080`);
  say(`  ${c('grey', 'tunnel')}     https://${env.NGROK_DOMAIN ?? 'unmoved-thinner-daintily.ngrok-free.dev'}`);
  say('');
}

main().catch((err) => {
  say(`\n${c('red', '✗')} ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
