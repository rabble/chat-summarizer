import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { openDatabase, type GravediggerDatabase } from '../../src/db/database.js';
import { recordConnected, recordDisconnected } from '../../src/gaps/gap-tracker.js';
import { startProcessHeartbeat } from '../../src/health/process-heartbeat.js';
import { createTemporaryDatabase, type TemporaryDatabase } from '../support/temp-database.js';

describe('process liveness during an offline cooldown', () => {
  let temporary: TemporaryDatabase;
  let database: GravediggerDatabase;
  let stop: (() => void) | undefined;
  beforeEach(() => { vi.useFakeTimers(); temporary = createTemporaryDatabase(); database = openDatabase(temporary.path); });
  afterEach(() => { stop?.(); stop = undefined; vi.useRealTimers(); database.close(); temporary.cleanup(); });
  test('refreshes liveness while disconnected without erasing the capture gap', () => {
    recordConnected(database, 100);
    recordDisconnected(database, 200, 'session_recovery');
    stop = startProcessHeartbeat(database);
    const initial = Date.now();
    vi.advanceTimersByTime(120_000);
    expect(database.prepare('SELECT status,observed_at,last_heartbeat_at FROM connector_state').get())
      .toEqual({ status: 'disconnected', observed_at: 200, last_heartbeat_at: initial + 120_000 });
    expect(database.prepare('SELECT started_at,ended_at FROM gaps').get()).toEqual({ started_at: 200, ended_at: null });
    stop();
    vi.advanceTimersByTime(120_000);
    expect(database.prepare('SELECT last_heartbeat_at FROM connector_state').pluck().get()).toBe(initial + 120_000);
  });
  test('records an unclean-startup gap before replacing a previous process heartbeat', () => {
    recordConnected(database, 100);
    stop = startProcessHeartbeat(database);
    expect(database.prepare('SELECT started_at FROM gaps').pluck().get()).toBe(100);
    expect(database.prepare('SELECT last_heartbeat_at FROM connector_state').pluck().get()).toBe(Date.now());
  });
});
