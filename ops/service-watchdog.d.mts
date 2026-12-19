export function recoveryDecision(running: boolean, connection: {
  status: string; healthy: boolean; requiresAction: boolean; heartbeatAgeMs: number | null;
}): { restart: boolean; reason: string };
