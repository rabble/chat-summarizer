import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import pino from 'pino';

import { openDatabase, type GravediggerDatabase } from '../../src/db/database.js';
import { claimNextJob, enqueueJob, RetryLaterError } from '../../src/jobs/job-queue.js';
import { drainDueJobs, startJobWorker } from '../../src/jobs/job-worker.js';
import { storeMessage } from '../../src/messages/message-store.js';
import {
  createTemporaryDatabase,
  type TemporaryDatabase,
} from '../support/temp-database.js';

describe('job worker', () => {
  let temporaryDatabase: TemporaryDatabase;
  let database: GravediggerDatabase;

  beforeEach(() => {
    temporaryDatabase = createTemporaryDatabase();
    database = openDatabase(temporaryDatabase.path);
  });

  afterEach(() => {
    database.close();
    temporaryDatabase.cleanup();
  });

  test('drains segment jobs into idempotent thread assignments', async () => {
    store('m1', 1_000);
    store('m2', 2_000);

    await expect(drainDueJobs(database, { now: () => 3_000 })).resolves.toEqual({
      claimed: 2,
      completed: 2,
      failed: 0,
      dead: 0,
      reachedLimit: false,
    });
    expect(database.prepare(
      "SELECT count(*) FROM jobs WHERE status = 'pending'",
    ).pluck().get()).toBe(0);
    expect(database.prepare('SELECT count(*) FROM thread_messages').pluck().get()).toBe(2);
    expect(database.prepare('SELECT count(*) FROM threads').pluck().get()).toBe(1);
  });

  test('dead-letters an unsupported job through the queue failure path', async () => {
    enqueueJob(database, {
      kind: 'unknown_kind',
      payload: {},
      maxAttempts: 1,
    }, 1_000);

    await expect(drainDueJobs(database, { now: () => 2_000 })).resolves.toEqual({
      claimed: 1,
      completed: 0,
      failed: 1,
      dead: 1,
      reachedLimit: false,
    });
    expect(database.prepare(
      'SELECT status, attempts, last_error FROM jobs WHERE id = 1',
    ).get()).toEqual({
      status: 'dead',
      attempts: 1,
      last_error: 'Unsupported job kind: unknown_kind',
    });
  });

  test('keeps delivery queued through a long connection outage without exhausting its failure budget', async () => {
    enqueueJob(database, { kind: 'build_digest', payload: {}, maxAttempts: 1 }, 0);
    for (let minute = 0; minute < 20; minute += 1) {
      await drainDueJobs(database, { now: () => minute * 60_000,
        buildDigest: async () => { throw new RetryLaterError('WhatsApp connection unavailable'); } });
      expect(database.prepare('SELECT status, attempts FROM jobs WHERE id = 1').get())
        .toEqual({ status: 'pending', attempts: 0 });
    }
    const report = await drainDueJobs(database, { now: () => 20 * 60_000, buildDigest: async () => {} });
    expect(report.completed).toBe(1);
    expect(database.prepare('SELECT status FROM jobs WHERE id = 1').pluck().get()).toBe('completed');
  });

  test('eventually reclaims a previous process job that was too young to recover at startup', async () => {
    vi.useFakeTimers();
    const earlier = Date.now() - 4 * 60_000;
    enqueueJob(database, { kind: 'segment_window', payload: {
      groupJid: '120363000000000000@g.us', messageExternalId: 'synthetic', timestampMs: 0,
    } }, earlier);
    claimNextJob(database, earlier);
    const worker = startJobWorker({ database, logger: pino({ level: 'silent' }) });
    try {
      await vi.advanceTimersByTimeAsync(62_000);
      expect(database.prepare('SELECT status FROM jobs WHERE id=1').pluck().get()).toBe('completed');
    } finally { await worker.stop(); vi.useRealTimers(); }
  });

  test('waking a busy worker does not start a second drain or lose shutdown tracking', async () => {
    vi.useFakeTimers();
    enqueueJob(database, { kind: 'build_digest', payload: {} });
    enqueueJob(database, { kind: 'build_digest', payload: {} });
    const finishes: Array<() => void> = [];
    const worker = startJobWorker({ database, logger: pino({ level: 'silent' }),
      buildDigest: () => new Promise<void>(resolve => { finishes.push(resolve); }) });
    try {
      await vi.advanceTimersByTimeAsync(0);
      worker.wake();
      await vi.advanceTimersByTimeAsync(0);
      expect(database.prepare("SELECT count(*) FROM jobs WHERE status='running'").pluck().get()).toBe(1);
    } finally {
      const stopped = worker.stop();
      for (const finish of finishes) finish();
      await stopped;
      vi.useRealTimers();
    }
  });

  test('stops between jobs when the worker is shutting down', async () => {
    enqueueJob(database, { kind: 'build_digest', payload: {} }, 1_000);
    enqueueJob(database, { kind: 'unknown_kind', payload: {}, maxAttempts: 1 }, 1_000);
    let keepRunning = true;

    await expect(drainDueJobs(database, {
      now: () => 2_000,
      shouldContinue: () => keepRunning,
      buildDigest: async () => { keepRunning = false; },
    })).resolves.toMatchObject({ claimed: 1, completed: 1 });
    expect(database.prepare(
      "SELECT count(*) FROM jobs WHERE status = 'pending'",
    ).pluck().get()).toBe(1);
  });

  test('services event-loop callbacks between synchronous jobs', async () => {
    store('m1', 1_000);
    store('m2', 2_000);
    let keepRunning = true;
    const callback = new Promise<void>((resolve) => {
      setImmediate(() => {
        keepRunning = false;
        resolve();
      });
    });

    const report = await drainDueJobs(database, {
      now: () => 3_000,
      shouldContinue: () => keepRunning,
    });
    await callback;

    expect(report.claimed).toBe(1);
    expect(database.prepare(
      "SELECT count(*) FROM jobs WHERE status = 'pending'",
    ).pluck().get()).toBe(1);
  });

  function store(externalId: string, timestampMs: number): void {
    storeMessage(database, {
      externalId,
      groupJid: '120@g.us',
      senderJid: `${externalId}@s.whatsapp.net`,
      senderName: externalId,
      timestampMs,
      messageType: 'conversation',
      text: `Message ${externalId}`,
      quotedExternalId: null,
      rawJson: '{}',
    }, timestampMs);
  }
});
