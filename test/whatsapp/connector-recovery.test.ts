import { EventEmitter } from 'node:events';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { fetchLatestWaWebVersion, makeWASocket, type WASocket, type ConnectionState } from '@whiskeysockets/baileys';
import { loadConfig } from '../../src/config.js';
import { openDatabase, type GravediggerDatabase } from '../../src/db/database.js';
import { loadAuthState } from '../../src/whatsapp/auth-state.js';
import { startConnector, type RunningConnector } from '../../src/whatsapp/connector.js';
import { enqueueJob } from '../../src/jobs/job-queue.js';
import { drainDueJobs } from '../../src/jobs/job-worker.js';
import { createTemporaryDatabase, type TemporaryDatabase } from '../support/temp-database.js';

vi.mock('@whiskeysockets/baileys', async (original) => ({
  ...await original<typeof import('@whiskeysockets/baileys')>(),
  makeWASocket: vi.fn(),
  fetchLatestWaWebVersion: vi.fn(),
}));

describe('connector recovery at the socket boundary', () => {
  let temporary: TemporaryDatabase;
  let database: GravediggerDatabase;
  let connector: RunningConnector | undefined;
  let sockets: Array<{ events: EventEmitter; auth: Parameters<typeof makeWASocket>[0]['auth']; ended: boolean; onEnd?: () => void;
    lookup?: () => Promise<Array<{ exists: boolean; jid: string }>> }>;
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
    temporary = createTemporaryDatabase();
    database = openDatabase(temporary.path);
    sockets = [];
    vi.mocked(fetchLatestWaWebVersion).mockResolvedValue({ version: [2, 3000, 1], isLatest: true });
    vi.mocked(makeWASocket).mockImplementation(options => {
      const entry: typeof sockets[number] = { events: new EventEmitter(), auth: options.auth, ended: false };
      sockets.push(entry);
      return { ev: entry.events, ws: new EventEmitter(),
        end: () => { entry.ended = true; entry.onEnd?.(); entry.events.emit('connection.update', closed(428)); },
        groupFetchAllParticipating: async () => ({}),
        onWhatsApp: async () => entry.lookup ? entry.lookup() : [{ exists: true, jid: '15550123456@s.whatsapp.net' }],
        sendMessage: async () => ({ key: { id: 'synthetic' } }),
      } as unknown as WASocket;
    });
  });
  afterEach(async () => {
    await connector?.stop();
    connector = undefined;
    vi.useRealTimers();
    database.close();
    temporary.cleanup();
  });
  const state = () => database.prepare('SELECT status FROM connector_state').pluck().get();
  const flush = async () => { for (let i = 0; i < 20; i += 1) await new Promise<void>(resolve => setImmediate(resolve)); };
  const start = async () => {
    connector = await startConnector({ database, config: loadConfig({
      GRAVEDIGGER_DATABASE_PATH: temporary.path, GRAVEDIGGER_AUTH_DIR: join(temporary.directory, 'auth'),
      GRAVEDIGGER_GROUP_JIDS: '120363000000000000@g.us', GRAVEDIGGER_DIGEST_RECIPIENT: '+15550123456',
      GRAVEDIGGER_LOG_LEVEL: 'silent', GRAVEDIGGER_AUTO_DIGEST_ENABLED: 'false',
    }) });
    await flush();
    return connector;
  };

  test('a revoked login rejects pending delivery and shuts down without orphan timers', async () => {
    const running = await start();
    const pending = expect(running.deliverDigest('synthetic newsletter')).rejects.toThrow(/stopp|operator/i);
    sockets[0]!.events.emit('connection.update', closed(401));
    await pending;
    await running.stop();
    expect(state()).toBe('logged_out');
    expect(vi.getTimerCount()).toBe(0);
  });

  test('shutdown defers a delivery already inside recipient lookup without consuming its last attempt', async () => {
    const running = await start();
    const socket = sockets[0]!;
    socket.events.emit('connection.update', { connection: 'open' });
    let rejectLookup: ((error: Error) => void) | undefined;
    socket.lookup = () => new Promise((_resolve, reject) => { rejectLookup = reject; });
    socket.onEnd = () => rejectLookup!(Object.assign(new Error('Connection Closed'), { output: { statusCode: 428 } }));
    enqueueJob(database, { kind: 'build_digest', payload: {}, maxAttempts: 1 }, 0);
    const work = drainDueJobs(database, { now: () => 0, buildDigest: () => running.deliverDigest('synthetic') });
    await flush();
    await Promise.all([running.stop(), work]);
    expect(database.prepare('SELECT status,attempts FROM jobs WHERE id=1').get()).toEqual({ status: 'pending', attempts: 0 });
  });

  test('transport failure during delivery reconnects and completes the deferred job later', async () => {
    const running = await start();
    sockets[0]!.events.emit('connection.update', { connection: 'open' });
    sockets[0]!.lookup = async () => { throw Object.assign(new Error('Connection Closed'), { output: { statusCode: 428 } }); };
    enqueueJob(database, { kind: 'build_digest', payload: {}, maxAttempts: 1 }, 0);
    await drainDueJobs(database, { now: () => 0, buildDigest: () => running.deliverDigest('synthetic') });
    expect(database.prepare('SELECT status,attempts FROM jobs WHERE id=1').get()).toEqual({ status: 'pending', attempts: 0 });
    await vi.advanceTimersByTimeAsync(1_000);
    await flush();
    sockets[1]!.events.emit('connection.update', { connection: 'open' });
    await drainDueJobs(database, { now: () => 60_000, buildDigest: () => running.deliverDigest('synthetic') });
    expect(database.prepare('SELECT status FROM jobs WHERE id=1').pluck().get()).toBe('completed');
  });

  test('an unregistered recipient remains an ordinary bounded configuration failure', async () => {
    const running = await start();
    sockets[0]!.events.emit('connection.update', { connection: 'open' });
    sockets[0]!.lookup = async () => [];
    enqueueJob(database, { kind: 'build_digest', payload: {}, maxAttempts: 1 }, 0);
    await drainDueJobs(database, { now: () => 0, buildDigest: () => running.deliverDigest('synthetic') });
    expect(database.prepare('SELECT status,attempts FROM jobs WHERE id=1').get()).toEqual({ status: 'dead', attempts: 1 });
  });

  test('bounds delivery waiting while offline', async () => {
    const running = await start();
    const pending = expect(running.deliverDigest('synthetic newsletter')).rejects.toThrow(/timed out/i);
    await vi.advanceTimersByTimeAsync(60_001);
    await pending;
  });

  test('bounds a recipient lookup that never responds even while the socket appears connected', async () => {
    const running = await start();
    sockets[0]!.events.emit('connection.update', { connection: 'open' });
    sockets[0]!.lookup = () => new Promise(() => {});
    const pending = expect(running.deliverDigest('synthetic')).rejects.toThrow(/interrupted/i);
    await vi.advanceTimersByTimeAsync(60_001);
    await pending;
    expect(state()).toBe('disconnected');
  });

  test('duplicate and stale close events cannot create competing connections', async () => {
    await start();
    const first = sockets[0]!;
    first.events.emit('connection.update', { connection: 'open' });
    first.events.emit('connection.update', closed(503));
    first.events.emit('connection.update', closed(503));
    await vi.advanceTimersByTimeAsync(1_000);
    await flush();
    expect(sockets).toHaveLength(2);
    sockets[1]!.events.emit('connection.update', { connection: 'open' });
    first.events.emit('connection.update', closed(500));
    first.events.emit('connection.update', { connection: 'open' });
    await vi.advanceTimersByTimeAsync(31_000);
    expect(sockets).toHaveLength(2);
    expect(state()).toBe('connected');
  });

  test('reloads persisted credentials before recovering an ambiguous invalid-session response', async () => {
    await start();
    const first = sockets[0]!;
    const saved = await loadAuthState(join(temporary.directory, 'auth'));
    await saved.updateAndSave({ registered: true });
    first.events.emit('connection.update', closed(500));
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.waitFor(() => expect(sockets).toHaveLength(2));
    expect(sockets).toHaveLength(2);
    expect(sockets[1]!.auth.creds).not.toBe(first.auth.creds);
    expect(sockets[1]!.auth.creds.registered).toBe(true);
  });

  test('recovers a synchronous socket-construction failure', async () => {
    const factory = vi.mocked(makeWASocket).getMockImplementation()!;
    vi.mocked(makeWASocket).mockImplementationOnce(() => { throw new Error('synthetic initialization failure'); });
    await start();
    vi.mocked(makeWASocket).mockImplementation(factory);
    await vi.advanceTimersByTimeAsync(1_000);
    await flush();
    expect(sockets).toHaveLength(1);
    sockets[0]!.events.emit('connection.update', { connection: 'open' });
    expect(state()).toBe('connected');
  });

  test('flushes final credential updates before reloading a failed session', async () => {
    await start();
    const first = sockets[0]!;
    first.onEnd = () => { first.events.emit('creds.update', { registered: true }); };
    first.events.emit('connection.update', closed(500));
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.waitFor(() => expect(sockets).toHaveLength(2));
    expect(sockets).toHaveLength(2);
    expect(sockets[1]!.auth.creds.registered).toBe(true);
    const persisted = await loadAuthState(join(temporary.directory, 'auth'));
    expect(persisted.state.creds.registered).toBe(true);
  });

  test('a stalled connection attempt is replaced and cannot open a late socket after shutdown', async () => {
    let finish: ((value: { version: [number, number, number]; isLatest: boolean }) => void) | undefined;
    vi.mocked(fetchLatestWaWebVersion).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    await start();
    expect(sockets).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(31_000);
    await flush();
    expect(sockets).toHaveLength(1);
    await connector!.stop();
    finish!({ version: [2, 3000, 1], isLatest: true });
    await flush();
    expect(sockets).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  test('allows a person time to scan a pairing QR instead of repeatedly replacing the socket', async () => {
    await start();
    const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try { sockets[0]!.events.emit('connection.update', { qr: 'synthetic-pairing-code' }); }
    finally { output.mockRestore(); }
    await vi.advanceTimersByTimeAsync(31_000);
    await flush();
    expect(sockets).toHaveLength(1);
    expect(sockets[0]!.ended).toBe(false);
  });
});

function closed(statusCode: number): Partial<ConnectionState> {
  const error = Object.assign(new Error('synthetic disconnect'), { output: { statusCode } });
  return { connection: 'close', lastDisconnect: { error, date: new Date() } };
}
