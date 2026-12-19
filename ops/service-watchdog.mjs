import { execFileSync, spawnSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export function recoveryDecision(running, connection) {
  if (connection.requiresAction) return { restart: false, reason: 'operator-action-required' };
  if (!running) return { restart: true, reason: 'service-not-running' };
  if (connection.status === 'connected' && connection.heartbeatAgeMs !== null && connection.heartbeatAgeMs >= 120_000) {
    return { restart: true, reason: 'stale-heartbeat' };
  }
  return { restart: false, reason: connection.healthy ? 'healthy' : 'connector-retrying' };
}

async function main() {
  if (process.platform !== 'darwin') throw new Error('This service watchdog requires macOS');
  const label = process.argv[2] ?? 'org.communitybrief.agent';
  if (!/^[a-zA-Z0-9.-]+$/.test(label)) throw new Error('Invalid service label');
  const service = `gui/${process.getuid()}/${label}`;
  const report = spawnSync('/bin/launchctl', ['print', service], { encoding: 'utf8', timeout: 10_000 });
  if (report.status !== 0) {
    console.log(JSON.stringify({ restart: false, reason: 'service-not-loaded' }));
    return;
  }
  // Never print launchctl's full report: it can include inherited credentials.
  const pid = Number(report.stdout.match(/\n\s*pid = (\d+)/)?.[1] ?? 0);
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const health = JSON.parse(execFileSync(process.execPath, [join(root, 'dist/cli.js'), 'health', '--json'],
    { cwd: process.cwd(), encoding: 'utf8', timeout: 15_000, stdio: ['ignore', 'pipe', 'pipe'] }));
  if (!health.connection) throw new Error('Connection health is unavailable');
  const decision = recoveryDecision(pid !== 0, health.connection);
  if (decision.restart) {
    let force = false;
    if (pid) {
      execFileSync('/bin/launchctl', ['kill', 'SIGTERM', service], { stdio: 'pipe', timeout: 10_000 });
      const deadline = Date.now() + 20_000;
      while (Date.now() < deadline) {
        try { process.kill(pid, 0); }
        catch (error) { if (error.code === 'ESRCH') break; throw error; }
        await new Promise(resolve => setTimeout(resolve, 250));
      }
      try { process.kill(pid, 0); force = true; }
      catch (error) { if (error.code !== 'ESRCH') throw error; }
    }
    execFileSync('/bin/launchctl', ['kickstart', ...(force ? ['-k'] : []), service], { stdio: 'pipe', timeout: 10_000 });
  }
  console.log(JSON.stringify(decision));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  void main().catch(() => {
    // Raw subprocess errors may include private output; keep diagnostics categorical.
    console.error(JSON.stringify({ restart: false, reason: 'watchdog-check-failed' }));
    process.exitCode = 1;
  });
}
