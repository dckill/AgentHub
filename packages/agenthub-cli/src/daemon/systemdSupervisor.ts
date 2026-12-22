import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { homedir } from 'node:os';
import { AGENTHUB_DAEMON_SERVICE_NAME, getLinuxSystemdServiceFile } from './linux/install';

export function isSystemdDaemonInstalled(options?: {
  platform?: NodeJS.Platform;
  homeDir?: string;
  exists?: (path: string) => boolean;
}): boolean {
  if ((options?.platform ?? process.platform) !== 'linux') return false;
  const home = options?.homeDir ?? homedir();
  if (process.env.AGENTHUB_VARIANT === 'dev' || process.env.AGENTHUB_CLI_ROOT ||
      (process.env.AGENTHUB_HOME_DIR && resolve(process.env.AGENTHUB_HOME_DIR) !== resolve(home,'.agenthub'))) return false;
  const serviceFile = getLinuxSystemdServiceFile(home);
  return (options?.exists ?? existsSync)(serviceFile);
}

export function startSystemdDaemon(): void {
  execFileSync(
    'systemctl',
    ['--user', 'start', `${AGENTHUB_DAEMON_SERVICE_NAME}.service`],
    { stdio: 'ignore' },
  );
}

export function restartSystemdDaemon(): void {
  execFileSync(
    'systemctl',
    ['--user', 'restart', `${AGENTHUB_DAEMON_SERVICE_NAME}.service`],
    { stdio: 'ignore' },
  );
}
