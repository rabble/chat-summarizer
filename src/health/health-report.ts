import type { GravediggerDatabase } from '../db/database.js';

export type HealthReport = {
  databasePath: string;
  lastMessageAt: number | null;
  connection: {
    status: string;
    observedAt: number | null;
    heartbeatAgeMs: number | null;
    healthy: boolean;
    requiresAction: boolean;
  };
  openGap: { startedAt: number; cause: string } | null;
  jobs: {
    pending: number;
    running: number;
    dead: number;
    byKind: Array<{
      kind: string;
      status: 'pending' | 'running' | 'dead';
      count: number;
    }>;
  };
  unsupportedMessages: number;
};

export function buildHealthReport(
  database: GravediggerDatabase,
  databasePath: string,
): HealthReport {
  const connection = database.prepare(
    'SELECT status, observed_at, last_heartbeat_at FROM connector_state WHERE singleton = 1',
  ).get() as { status: string; observed_at: number; last_heartbeat_at: number | null } | undefined;
  const heartbeatAgeMs = connection?.last_heartbeat_at == null ? null : Math.max(0, Date.now() - connection.last_heartbeat_at);
  const lastMessageAt = database
    .prepare('SELECT max(timestamp_ms) FROM messages')
    .pluck()
    .get() as number | null;
  const gap = database
    .prepare(
      `SELECT started_at, cause
         FROM gaps
        WHERE ended_at IS NULL
        ORDER BY started_at DESC, id DESC
        LIMIT 1`,
    )
    .get() as { started_at: number; cause: string } | undefined;
  const jobRows = database
    .prepare(
      `SELECT kind, status, count(*) AS count
         FROM jobs
        WHERE status IN ('pending', 'running', 'dead')
        GROUP BY kind, status
        ORDER BY kind, status`,
    )
    .all() as Array<{
      kind: string;
      status: 'pending' | 'running' | 'dead';
      count: number;
    }>;
  const countStatus = (status: 'pending' | 'running' | 'dead'): number =>
    jobRows
      .filter((row) => row.status === status)
      .reduce((total, row) => total + row.count, 0);

  return {
    databasePath,
    lastMessageAt,
    connection: {
      status: connection?.status ?? 'unknown',
      observedAt: connection?.observed_at ?? null,
      heartbeatAgeMs,
      healthy: connection?.status === 'connected' && heartbeatAgeMs !== null && heartbeatAgeMs < 90_000,
      requiresAction: connection?.status === 'logged_out',
    },
    openGap:
      gap === undefined ? null : { startedAt: gap.started_at, cause: gap.cause },
    jobs: {
      pending: countStatus('pending'),
      running: countStatus('running'),
      dead: countStatus('dead'),
      byKind: jobRows,
    },
    unsupportedMessages: database
      .prepare('SELECT count(*) FROM unsupported_messages')
      .pluck()
      .get() as number,
  };
}
