import { chmodSync, existsSync, mkdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

export const serviceLabel = 'org.communitybrief.agent';
export const watchdogLabel = 'org.communitybrief.watchdog';

const xml = (value) => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;')
  .replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&apos;');

export function renderWatchdogAgent({ projectRoot, nodePath, userHome }) {
  for (const value of [projectRoot, nodePath, userHome]) {
    if (!isAbsolute(value)) throw new Error('Service paths must be absolute');
  }
  const args = ['/usr/bin/env', '-i', `HOME=${userHome}`,
    'PATH=/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin', 'NODE_ENV=production',
    nodePath, join(projectRoot, 'ops/service-watchdog.mjs'), serviceLabel];
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>${watchdogLabel}</string>
  <key>ProgramArguments</key><array>
${args.map(arg => `    <string>${xml(arg)}</string>`).join('\n')}
  </array>
  <key>WorkingDirectory</key><string>${xml(projectRoot)}</string>
  <key>RunAtLoad</key><true/>
  <key>StartInterval</key><integer>60</integer>
  <key>Umask</key><integer>63</integer>
  <key>ProcessType</key><string>Background</string>
  <key>StandardOutPath</key><string>${xml(join(projectRoot, 'data/watchdog.stdout.log'))}</string>
  <key>StandardErrorPath</key><string>${xml(join(projectRoot, 'data/watchdog.stderr.log'))}</string>
</dict></plist>
`;
}

export function prepareServiceFiles(projectRoot) {
  const data = join(projectRoot, 'data');
  mkdirSync(data, { recursive: true, mode: 0o700 });
  // mkdir's mode does not tighten a directory created during terminal pairing.
  chmodSync(data, 0o700);
  chmodSync(join(projectRoot, '.env'), 0o600);
}

export function renderLaunchAgent({ projectRoot, nodePath, userHome }) {
  for (const value of [projectRoot, nodePath, userHome]) {
    if (!isAbsolute(value)) throw new Error('Service paths must be absolute');
  }
  const args = ['/usr/bin/env', '-i', `HOME=${userHome}`,
    'PATH=/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin', 'NODE_ENV=production',
    nodePath, '--enable-source-maps', join(projectRoot, 'dist/cli.js'), 'start'];
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>${serviceLabel}</string>
  <key>ProgramArguments</key><array>
${args.map((arg) => `    <string>${xml(arg)}</string>`).join('\n')}
  </array>
  <key>WorkingDirectory</key><string>${xml(projectRoot)}</string>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
  <key>ProcessType</key><string>Standard</string>
  <key>Umask</key><integer>63</integer>
  <key>ExitTimeOut</key><integer>30</integer>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>StandardOutPath</key><string>${xml(join(projectRoot, 'data/service.stdout.log'))}</string>
  <key>StandardErrorPath</key><string>${xml(join(projectRoot, 'data/service.stderr.log'))}</string>
</dict></plist>
`;
}

function main() {
  const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const plist = renderLaunchAgent({ projectRoot, nodePath: process.execPath, userHome: homedir() });
  if (process.argv[2] === '--print') {
    process.stdout.write(plist);
    return;
  }
  if (process.argv[2] === '--print-watchdog') {
    process.stdout.write(renderWatchdogAgent({ projectRoot, nodePath: process.execPath, userHome: homedir() }));
    return;
  }
  if (process.argv[2] !== '--install') throw new Error('Use --print, --print-watchdog, or --install');
  if (process.platform !== 'darwin') throw new Error('LaunchAgents require macOS');
  if (process.versions.node.split('.')[0] !== '24') throw new Error('Use Node.js 24 LTS');
  if (!existsSync(join(projectRoot, 'dist/cli.js'))) throw new Error('Run npm run build first');
  if (!existsSync(join(projectRoot, '.env'))) throw new Error('Configure .env first');
  const directory = join(homedir(), 'Library/LaunchAgents');
  const path = join(directory, `${serviceLabel}.plist`);
  const watchdogPath = join(directory, `${watchdogLabel}.plist`);
  if (existsSync(path) || existsSync(watchdogPath)) throw new Error('Agent already exists; follow docs/operations.md to update it');
  mkdirSync(directory, { recursive: true });
  prepareServiceFiles(projectRoot);
  const created = [];
  let bootstrapped = false;
  try {
    for (const [destination, contents] of [[path, plist], [watchdogPath, renderWatchdogAgent({ projectRoot, nodePath: process.execPath, userHome: homedir() })]]) {
      writeFileSync(destination, contents, { flag: 'wx', mode: 0o600 });
      created.push(destination);
      execFileSync('plutil', ['-lint', destination], { stdio: 'inherit' });
    }
    execFileSync('launchctl', ['bootstrap', `gui/${process.getuid()}`, path], { stdio: 'inherit' });
    bootstrapped = true;
    execFileSync('launchctl', ['bootstrap', `gui/${process.getuid()}`, watchdogPath], { stdio: 'inherit' });
  } catch (error) {
    if (bootstrapped) {
      try { execFileSync('launchctl', ['bootout', `gui/${process.getuid()}/${serviceLabel}`], { stdio: 'ignore' }); } catch { /* Preserve the original installation error. */ }
    }
    for (const destination of created) unlinkSync(destination);
    throw error;
  }
  console.log(`Installed ${serviceLabel} and ${watchdogLabel}; see docs/operations.md for status and logs.`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { main(); } catch (error) { console.error(error.message); process.exitCode = 1; }
}
