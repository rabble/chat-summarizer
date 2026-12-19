import { describe, expect, test } from 'vitest';
import { recoveryDecision } from '../../ops/service-watchdog.mjs';

describe('service watchdog recovery policy', () => {
  const healthy = { status: 'connected', healthy: true, requiresAction: false, heartbeatAgeMs: 1_000 };
  test('restarts an unexpectedly stopped process even after a clean exit', () => {
    expect(recoveryDecision(false, { ...healthy, status: 'disconnected', healthy: false }).restart).toBe(true);
  });
  test('restarts a running process with a stale connected heartbeat', () => {
    expect(recoveryDecision(true, { ...healthy, healthy: false, heartbeatAgeMs: 120_000 }).restart).toBe(true);
  });
  test('leaves healthy processes and deliberate retry cooldowns alone', () => {
    expect(recoveryDecision(true, healthy).restart).toBe(false);
    expect(recoveryDecision(true, { ...healthy, status: 'disconnected', healthy: false }).restart).toBe(false);
  });
  test('recovers a stalled event loop while the connection is in an offline cooldown', () => {
    expect(recoveryDecision(true, { ...healthy, status: 'disconnected', healthy: false, heartbeatAgeMs: 120_000 }).restart).toBe(true);
  });
  test('never restarts a revoked or replaced session into an authentication loop', () => {
    expect(recoveryDecision(false, { ...healthy, status: 'logged_out', healthy: false, requiresAction: true }).restart).toBe(false);
  });
});
