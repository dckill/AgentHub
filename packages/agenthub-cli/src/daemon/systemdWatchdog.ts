import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { probeControl } from './maintenancePolicy';
import type { DaemonLocallyPersistedState } from '@/persistence';

export const notifyPath = '/usr/bin/systemd-notify';

/** Only the supervised process may feed the OS watchdog. Network outages aren't local hangs. */
export function startSystemdWatchdog(
    state: DaemonLocallyPersistedState,
    env = process.env,
    ping = probeControl,
    notify = () => {
        execFile(notifyPath, ['WATCHDOG=1'], { timeout: 3000 }, () => {});
    },
) {
    const timeout = Number(env.WATCHDOG_USEC) / 1000;
    if (
        !env.NOTIFY_SOCKET ||
        !env.INVOCATION_ID ||
        !Number.isFinite(timeout) ||
        timeout < 10000 ||
        (env.WATCHDOG_PID && Number(env.WATCHDOG_PID) !== process.pid) ||
        !existsSync(notifyPath)
    )
        return () => {};
    let stopped = false;
    let pending = false;
    const check = async () => {
        if (pending || stopped) return;
        pending = true;
        try {
            const response = await ping(state);
            if (!stopped && response.ok) notify();
        } finally {
            pending = false;
        }
    };
    const timer = setInterval(check, Math.min(30000, Math.floor(timeout / 4)));
    timer.unref();
    void check();
    return () => {
        stopped = true;
        clearInterval(timer);
    };
}
