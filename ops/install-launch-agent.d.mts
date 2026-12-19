export const serviceLabel: string;
export const watchdogLabel: string;
export function renderWatchdogAgent(paths: Parameters<typeof renderLaunchAgent>[0]): string;
export function prepareServiceFiles(projectRoot: string): void;
export function renderLaunchAgent(paths: { projectRoot: string; nodePath: string; userHome: string }): string;
