#!/usr/bin/env node
/**
 * One command to run LeadLine locally.
 *
 *   pnpm dev            everything: tunnel, api, worker, owner app, ops dash, demo site
 *   pnpm dev --local    no ngrok — links point at localhost, nothing is reachable from outside
 *   pnpm dev --only api,worker
 *
 * Three things this does that starting five terminals by hand does not:
 *
 *  1. The tunnel comes up *first*, and its URL is injected into the API and
 *     worker as PUBLIC_API_URL before they boot. `env` is read once at boot,
 *     so the old dance — start everything, start ngrok, edit .env, restart
 *     everything — could not be got right by accident. Now it cannot be got
 *     wrong: a link in outgoing mail is always reachable.
 *  2. It writes the resolved URLs to .env.local, which shared/src/env.ts loads
 *     over .env. So a script run in a *second* terminal (quote:simulate,
 *     app:link, report:preview) sees the same tunnel without being told.
 *  3. It checks the ports and the env keys up front and says what is missing
 *     in one place, rather than five processes each failing differently.
 *
 * Zero dependencies on purpose: this is the thing that has to run before
 * anything else works, so it must not need anything else to work.
 */
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import http from 'node:http';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// ---------------------------------------------------------------------------
// Small talk
// ---------------------------------------------------------------------------

const COLOR = process.stdout.isTTY && !process.env.NO_COLOR;
const CODES = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  red: '\x1b[31m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  blue: '\x1b[34m',
  magenta: '\x1b[35m',
  cyan: '\x1b[36m',
  grey: '\x1b[90m',
};
const c = (name, text) => (COLOR ? `${CODES[name]}${text}${CODES.reset}` : String(text));
const say = (text = '') => process.stdout.write(`${text}\n`);
const bad = (text) => process.stderr.write(`${c('red', '✗')} ${text}\n`);
const warn = (text) => say(`${c('yellow', '!')} ${text}`);
const ok = (text) => say(`${c('green', '✓')} ${text}`);

// ---------------------------------------------------------------------------
// .env, read the same way shared/src/env.ts reads it
// ---------------------------------------------------------------------------

function parseEnvFile(file) {
  const out = {};
  if (!fs.existsSync(file)) return out;
  for (const raw of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    const quoted =
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"));
    if (quoted && value.length >= 2) value = value.slice(1, -1);
    // A key present but blank is an empty string, not absent — same rule the
    // runtime schema uses. Treat it as missing here so the report is honest.
    if (value !== '') out[key] = value;
  }
  return out;
}

const dotenv = parseEnvFile(path.join(root, '.env'));
const readEnv = (key, fallback) => process.env[key] ?? dotenv[key] ?? fallback;

// ---------------------------------------------------------------------------
// Ports and probes
// ---------------------------------------------------------------------------

const PORTS = { api: Number(readEnv('PORT', 3000)), dash: 5173, app: 5174, demo: 8080 };

/**
 * Asks by connecting, not by binding.
 *
 * The obvious version — bind the port and see whether it errors — reports
 * every port as free under WSL 1, whose network stack is a translation layer
 * over Winsock and does not refuse a second bind the way Linux does. Trying to
 * connect is the same question asked in a way both sides answer honestly.
 */
function portFree(port) {
  return new Promise((resolve) => {
    const socket = net.connect({ port, host: '127.0.0.1' });
    const done = (free) => {
      socket.destroy();
      resolve(free);
    };
    socket.setTimeout(1000);
    socket.once('connect', () => done(false));
    socket.once('timeout', () => done(true));
    socket.once('error', () => done(true));
  });
}

function getJson(url, timeoutMs = 2000) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { timeout: timeoutMs }, (res) => {
      let body = '';
      res.on('data', (chunk) => (body += chunk));
      res.on('end', () => {
        try {
          resolve(JSON.parse(body));
        } catch (err) {
          reject(err);
        }
      });
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(probe, { attempts, everyMs, label }) {
  for (let i = 0; i < attempts; i++) {
    const result = await probe().catch(() => null);
    if (result) return result;
    await sleep(everyMs);
  }
  throw new Error(`gave up waiting for ${label}`);
}

// ---------------------------------------------------------------------------
// Resolving package binaries
//
// `exports` blocks a deep import of tsx/dist/cli.mjs and vite/bin/vite.js, so
// resolve the package.json — which every package exports — and read `bin` from
// it. Works the same under pnpm, npm and yarn, which matters because the
// package manager here is not settled.
// ---------------------------------------------------------------------------

function binOf(pkg, fromDir) {
  const require_ = createRequire(path.join(fromDir, 'noop.js'));
  const manifestPath = require_.resolve(`${pkg}/package.json`);
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const entry = typeof manifest.bin === 'string' ? manifest.bin : manifest.bin?.[pkg];
  if (!entry) throw new Error(`${pkg} declares no bin`);
  return path.join(path.dirname(manifestPath), entry);
}

// ---------------------------------------------------------------------------
// The ngrok tunnel
// ---------------------------------------------------------------------------

const NGROK_DOMAIN = readEnv('NGROK_DOMAIN', 'unmoved-thinner-daintily.ngrok-free.dev');

/** ngrok's own local API. Present whenever a tunnel is running, ours or not. */
async function liveTunnel() {
  const data = await getJson('http://127.0.0.1:4040/api/tunnels', 1200);
  const tunnel = (data.tunnels ?? []).find((t) => String(t.public_url).startsWith('https://'));
  return tunnel?.public_url ?? null;
}

async function startTunnel(children) {
  // A static domain allows exactly one tunnel. If you already have one open in
  // another terminal, use it rather than fighting it for the domain.
  const existing = await liveTunnel().catch(() => null);
  if (existing) {
    ok(`reusing the ngrok tunnel already running at ${c('cyan', existing)}`);
    return existing;
  }

  const child = spawn(
    'ngrok',
    ['http', String(PORTS.api), '--url', `https://${NGROK_DOMAIN}`, '--log', 'stdout'],
    { cwd: root, env: process.env, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  children.push({ name: 'ngrok', child });

  // ngrok's stdout is its own log stream once --log stdout is set. Only the
  // errors are worth showing; readiness comes from the API below.
  const surface = (chunk) => {
    for (const line of String(chunk).split('\n')) {
      if (/lvl=(err|crit|eror)|ERR_NGROK/.test(line)) {
        process.stderr.write(`${c('magenta', 'ngrok ')} ${c('grey', '│')} ${line.trim()}\n`);
      }
    }
  };
  child.stdout.on('data', surface);
  child.stderr.on('data', surface);

  let died = null;
  child.on('exit', (code) => (died = code));

  try {
    const url = await waitFor(
      async () => (died === null ? await liveTunnel() : Promise.reject(new Error('exited'))),
      { attempts: 40, everyMs: 500, label: 'the ngrok tunnel' },
    );
    ok(`tunnel up at ${c('cyan', url)}`);
    return url;
  } catch {
    bad(
      died !== null
        ? `ngrok exited (code ${died}). Check your authtoken and that ${NGROK_DOMAIN} is your reserved domain.`
        : 'ngrok did not come up in 20s.',
    );
    bad(`Continuing without a tunnel — run with ${c('bold', '--local')} to skip this step.`);
    return null;
  }
}

// ---------------------------------------------------------------------------
// The demo site
//
// Served here rather than by `python -m http.server` so the API origin inside
// it can be rewritten to whatever the API is actually on. A hardcoded
// localhost:3000 in the page is a broken snippet the moment there is a tunnel.
// ---------------------------------------------------------------------------

function startDemo(apiBase) {
  const dir = path.join(root, 'demo');
  const server = http.createServer((req, res) => {
    const name = (req.url ?? '/').split('?')[0];
    const file = path.join(dir, name === '/' ? 'index.html' : name.replace(/^\/+/, ''));
    if (!file.startsWith(dir) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
      res.writeHead(404).end('not found');
      return;
    }
    if (file.endsWith('.html')) {
      const html = fs
        .readFileSync(file, 'utf8')
        .replaceAll('http://localhost:3000', apiBase)
        .replaceAll(`http://localhost:${PORTS.api}`, apiBase);
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(html);
      return;
    }
    res.writeHead(200).end(fs.readFileSync(file));
  });
  server.listen(PORTS.demo, '0.0.0.0');
  return server;
}

// ---------------------------------------------------------------------------
// Running the children
// ---------------------------------------------------------------------------

/** Buffers to whole lines, so two processes writing at once cannot interleave. */
function prefixed(name, color) {
  const label = c(color, name.padEnd(6));
  let held = '';
  return (chunk) => {
    held += chunk.toString();
    const lines = held.split('\n');
    held = lines.pop() ?? '';
    for (const line of lines) process.stdout.write(`${label} ${c('grey', '│')} ${line}\n`);
  };
}

function run({ name, color, command, args, cwd, env }, children) {
  const child = spawn(command, args, {
    cwd,
    env: { ...process.env, ...env, FORCE_COLOR: COLOR ? '1' : '0' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const write = prefixed(name, color);
  child.stdout.on('data', write);
  child.stderr.on('data', write);
  child.on('exit', (code, signal) => {
    if (shuttingDown || signal) return;
    bad(`${name} exited with code ${code}. Stopping everything.`);
    void shutdown(1);
  });
  children.push({ name, child });
  return child;
}

// ---------------------------------------------------------------------------
// Shutdown
//
// Children are deliberately left in *this* process group rather than detached.
//
// Ctrl-C sends SIGINT to the whole foreground group, so every child hears it
// directly as well as through the handler below — two independent paths to the
// same result. Detaching them would leave exactly one path, and anything that
// kills this process without warning would strand a vite on 5173/5174 and an
// ngrok holding the reserved domain, so the next `pnpm dev` could not start.
//
// SIGHUP is handled for the same reason: it is what arrives when the terminal
// window is closed rather than Ctrl-C pressed.
// ---------------------------------------------------------------------------

const running = [];
let demoServer = null;
let shuttingDown = false;

function stop(child, signal) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  try {
    child.kill(signal);
  } catch {
    // Already gone. Nothing to do.
  }
}

async function shutdown(code = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  say(`\n${c('grey', 'stopping…')}`);
  demoServer?.close();
  for (const { child } of running) stop(child, 'SIGTERM');
  // Long enough to close a pg pool and finish a log line, not long enough to
  // be annoying when something has already hung.
  await sleep(1500);
  for (const { child } of running) stop(child, 'SIGKILL');
  process.exit(code);
}

for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => void shutdown(0));

// Last resort. Synchronous, because nothing async runs after 'exit' — it only
// catches the paths that bypass shutdown() entirely, like an uncaught throw.
process.on('exit', () => {
  for (const { child } of running) stop(child, 'SIGKILL');
});

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

const ALL = ['api', 'worker', 'app', 'dash', 'demo'];

function parseArgs(argv) {
  const flags = new Set(argv.filter((a) => a.startsWith('-')));
  const onlyArg = argv.find((a) => a.startsWith('--only='));
  const onlyNext = argv[argv.indexOf('--only') + 1];
  const only =
    onlyArg?.slice('--only='.length) ?? (argv.includes('--only') ? onlyNext : undefined);
  return {
    help: flags.has('--help') || flags.has('-h'),
    tunnel: !flags.has('--local') && !flags.has('--no-tunnel'),
    services: only ? only.split(',').map((s) => s.trim()).filter(Boolean) : ALL,
  };
}

function usage() {
  say(`
${c('bold', 'pnpm dev')} — run the whole of LeadLine locally

  ${c('bold', 'pnpm dev')}                 tunnel, api, worker, owner app, ops dash, demo site
  ${c('bold', 'pnpm dev --local')}         skip ngrok; links point at localhost and reach nobody
  ${c('bold', 'pnpm dev --only api,worker')}
                            just those. Any of: ${ALL.join(', ')}

Everything stops together on Ctrl-C.
`);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) return usage();

  const unknown = args.services.filter((s) => !ALL.includes(s));
  if (unknown.length) {
    bad(`unknown service: ${unknown.join(', ')}. Choose from: ${ALL.join(', ')}`);
    process.exit(1);
  }
  const wants = (name) => args.services.includes(name);

  // --- the platform check, which is its own kind of confusing when it fails -
  await new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(root, 'scripts', 'preflight.cjs')], {
      stdio: 'inherit',
    });
    child.on('exit', (code) => (code === 0 ? resolve() : process.exit(code ?? 1)));
  });

  // --- env, said once, in one place ---------------------------------------
  if (!fs.existsSync(path.join(root, '.env'))) {
    bad('No .env. Run `pnpm bootstrap` first — it will create one from .env.example.');
    process.exit(1);
  }
  if (!readEnv('DATABASE_URL')) {
    bad('DATABASE_URL is not set in .env. Nothing can start without it.');
    process.exit(1);
  }
  if (/:6543\//.test(readEnv('DATABASE_URL', ''))) {
    warn(
      'DATABASE_URL is on port 6543 (transaction pooler). It does not support SET LOCAL ROLE, ' +
        'so tenant isolation will not work. Use the session pooler on 5432.',
    );
  }

  const soft = [
    ['ANTHROPIC_API_KEY', 'no AI replies — leads will be captured and the owner notified'],
    ['RESEND_API_KEY', 'no mail will send'],
    ['LEAD_LINK_SECRET', 'no Monday report and no lead links'],
    ['ADMIN_TOKEN', 'the ops dashboard at :5173 will answer 503'],
    ['DEV_TEST_EMAIL', 'seed sends have nowhere safe to go'],
  ].filter(([key]) => !readEnv(key));
  for (const [key, effect] of soft) warn(`${key} unset — ${effect}`);

  // --- ports, before five processes each discover this separately ----------
  const needed = [
    ...(wants('api') ? [['api', PORTS.api]] : []),
    ...(wants('app') ? [['owner app', PORTS.app]] : []),
    ...(wants('dash') ? [['ops dash', PORTS.dash]] : []),
    ...(wants('demo') ? [['demo site', PORTS.demo]] : []),
  ];
  const taken = [];
  for (const [label, port] of needed) if (!(await portFree(port))) taken.push(`${label} (:${port})`);
  if (taken.length) {
    bad(`Already in use: ${taken.join(', ')}`);
    bad('Another `pnpm dev` is probably still running. To clear it:');
    bad(`  ${c('bold', "pkill -f 'scripts/dev.mjs|vite/bin|ngrok http|cli.mjs watch'")}`);
    bad('WSL 1 shares the network stack with Windows, so it may also be a Windows process.');
    process.exit(1);
  }

  // --- the tunnel, first, so the URL exists before anything boots ----------
  let publicApiUrl = `http://localhost:${PORTS.api}`;
  if (args.tunnel && wants('api')) {
    const url = await startTunnel(running);
    if (url) publicApiUrl = url;
  } else if (!args.tunnel) {
    warn('--local: PUBLIC_API_URL stays on localhost. Do not trigger a real send.');
  }

  const appUrl = `http://localhost:${PORTS.app}`;
  // The owner app and the ops dashboard are browsers on this machine talking to
  // an API on this machine. Sending them round the tunnel would add a hop for
  // nothing — and worse, it would put them on a different site from the API,
  // which is what silently breaks the SameSite=Lax session cookie.
  const localApiUrl = `http://localhost:${PORTS.api}`;

  // --- hand the URLs to every process, including ones started elsewhere ----
  // shared/src/env.ts loads .env.local over .env, so a script run in another
  // terminal gets the live tunnel without being told about it.
  fs.writeFileSync(
    path.join(root, '.env.local'),
    [
      '# Written by `pnpm dev`. Gitignored, and safe to delete.',
      '# Loaded over .env so every process — including scripts you start in',
      '# another terminal — builds links against the tunnel that is actually up.',
      `PUBLIC_API_URL=${publicApiUrl}`,
      `APP_URL=${appUrl}`,
      '',
    ].join('\n'),
  );

  const shared = { PUBLIC_API_URL: publicApiUrl, APP_URL: appUrl };
  const tsx = binOf('tsx', root);

  if (wants('api')) {
    run(
      {
        name: 'api',
        color: 'green',
        command: process.execPath,
        args: [tsx, 'watch', path.join(root, 'api', 'src', 'index.ts')],
        cwd: root,
        env: shared,
      },
      running,
    );
  }
  if (wants('worker')) {
    run(
      {
        name: 'worker',
        color: 'blue',
        command: process.execPath,
        args: [tsx, 'watch', path.join(root, 'worker', 'src', 'index.ts')],
        cwd: root,
        env: shared,
      },
      running,
    );
  }
  for (const [name, dir, port, color] of [
    ['app', 'app', PORTS.app, 'cyan'],
    ['dash', 'dash', PORTS.dash, 'yellow'],
  ]) {
    if (!wants(name)) continue;
    run(
      {
        name,
        color,
        command: process.execPath,
        args: [binOf('vite', path.join(root, dir)), '--port', String(port), '--strictPort'],
        cwd: path.join(root, dir),
        env: { ...shared, VITE_API_URL: localApiUrl },
      },
      running,
    );
  }
  if (wants('demo')) demoServer = startDemo(publicApiUrl);

  // --- wait for the API, then say where everything is ----------------------
  let health = null;
  if (wants('api')) {
    health = await waitFor(
      async () => {
        const body = await getJson(`http://127.0.0.1:${PORTS.api}/health`, 1500);
        return body?.ok ? body : null;
      },
      { attempts: 60, everyMs: 500, label: 'the API' },
    ).catch(() => null);
  }

  const rows = [
    wants('api') && [
      'API',
      `http://localhost:${PORTS.api}`,
      health ? c('green', `db ${health.db}`) : c('red', 'not answering /health'),
    ],
    wants('api') &&
      publicApiUrl.startsWith('https://') && ['Tunnel', publicApiUrl, c('grey', `→ :${PORTS.api}`)],
    wants('app') && ['Owner app', appUrl, c('grey', 'the client-facing dashboard')],
    wants('dash') && [
      'Ops dash',
      `http://localhost:${PORTS.dash}`,
      readEnv('ADMIN_TOKEN') ? c('grey', 'ADMIN_TOKEN is set') : c('yellow', 'needs ADMIN_TOKEN'),
    ],
    wants('demo') && ['Demo site', `http://localhost:${PORTS.demo}`, c('grey', 'the embed snippet')],
    wants('worker') && [
      'Worker',
      c('grey', `polling every ${readEnv('WORKER_POLL_MS', '5000')}ms`),
      readEnv('REPORTS_ENABLED', 'true') === 'false'
        ? c('yellow', 'reports off')
        : c('grey', 'reports scheduled'),
    ],
  ].filter(Boolean);

  const pad = Math.max(...rows.map(([label]) => label.length));
  say('');
  say(c('grey', '  ─────────────────────────────────────────────────────────────'));
  for (const [label, value, note] of rows) {
    say(`  ${c('bold', label.padEnd(pad))}  ${value}${note ? `  ${note}` : ''}`);
  }
  say(c('grey', '  ─────────────────────────────────────────────────────────────'));
  if (!publicApiUrl.startsWith('https://') && wants('api')) {
    warn('Links in outgoing mail point at localhost and will be dead on arrival.');
  }
  if (wants('app') && publicApiUrl !== localApiUrl) {
    say(
      c(
        'grey',
        `  Customer-facing links use the tunnel; dashboard login links use ${localApiUrl},\n` +
          '  which is same-site with the app so the session cookie survives the redirect.',
      ),
    );
  }
  say(c('grey', '  Ctrl-C stops everything.'));
  say('');
}

main().catch((err) => {
  bad(err instanceof Error ? err.message : String(err));
  void shutdown(1);
});
