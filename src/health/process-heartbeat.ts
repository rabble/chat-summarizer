import type { GravediggerDatabase } from '../db/database.js';
import { recoverUncleanStartup } from '../gaps/gap-tracker.js';

export function startProcessHeartbeat(database: GravediggerDatabase): () => void {
  recoverUncleanStartup(database, Date.now());
  const update = (): void => {
    const now = Date.now();
    database.prepare(
      `INSERT INTO connector_state (singleton,status,observed_at,last_heartbeat_at)
       VALUES (1,'disconnected',?,?) ON CONFLICT(singleton) DO UPDATE SET
       last_heartbeat_at = excluded.last_heartbeat_at`,
    ).run(now, now);
  };
  update();
  const timer = setInterval(update, 30_000);
  timer.unref();
  return () => clearInterval(timer);
}
