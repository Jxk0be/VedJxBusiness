/**
 * Plain CommonJS, no dependencies, no esbuild — so it can run on either
 * platform and explain the problem before tsx dies with a wall of text.
 *
 * node_modules holds native binaries. Installing from Windows and running from
 * WSL (or the reverse) breaks both sides until you reinstall.
 */
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const pnpmDir = path.join(root, 'node_modules', '.pnpm');

function installedPlatform() {
  if (!fs.existsSync(pnpmDir)) return null;
  const entries = fs.readdirSync(pnpmDir);
  if (entries.some((e) => e.startsWith('@esbuild+win32-x64'))) return 'win32';
  if (entries.some((e) => e.startsWith('@esbuild+linux-x64'))) return 'linux';
  return null;
}

const installed = installedPlatform();
const current = process.platform;

if (installed && installed !== current) {
  const inWsl = current === 'linux' && root.startsWith('/mnt/');
  console.error(
    [
      '',
      `node_modules was installed for ${installed}, but you are running on ${current}.`,
      inWsl
        ? 'You are in WSL on a Windows drive. This repo is installed from Windows —'
        : 'This repo is installed from WSL —',
      inWsl
        ? 'run this from PowerShell or Git Bash instead.'
        : 'run this from WSL instead.',
      '',
      'To switch this repo to the current platform:',
      '  rm -rf node_modules */node_modules && pnpm install',
      '',
    ].join('\n'),
  );
  process.exit(1);
}
