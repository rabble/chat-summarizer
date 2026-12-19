import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { openDatabase, type GravediggerDatabase } from '../../src/db/database.js';
import { recordConnected, recordDisconnected } from '../../src/gaps/gap-tracker.js';
import { buildHealthReport } from '../../src/health/health-report.js';
import { createTemporaryDatabase, type TemporaryDatabase } from '../support/temp-database.js';

describe('connection health', () => {
  let temporary: TemporaryDatabase;
  let database: GravediggerDatabase;
  beforeEach(() => { temporary = createTemporaryDatabase(); database = openDatabase(temporary.path); });
  afterEach(() => { database.close(); temporary.cleanup(); });

  test('a stopped connector is unhealthy even if the database opens successfully', () => {
    recordConnected(database, Date.now());
    recordDisconnected(database, Date.now(), 'test_disconnect');
    expect(buildHealthReport(database, temporary.path)).toMatchObject({
      connection: { status: 'disconnected', healthy: false, requiresAction: false },
    });
  });
  test('a fresh heartbeat is healthy but a stale connected record is not', () => {
    recordConnected(database, Date.now() - 120_000);
    expect(buildHealthReport(database, temporary.path)).toMatchObject({ connection: { status: 'connected', healthy: false } });
    recordConnected(database, Date.now());
    expect(buildHealthReport(database, temporary.path)).toMatchObject({ connection: { status: 'connected', healthy: true } });
  });
  test('revoked sessions explicitly report required operator action', () => {
    recordConnected(database, Date.now());
    database.prepare('UPDATE connector_state SET status = ? WHERE singleton = 1').run('logged_out');
    expect(buildHealthReport(database, temporary.path)).toMatchObject({
      connection: { status: 'logged_out', healthy: false, requiresAction: true },
    });
  });
});
