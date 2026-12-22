import { afterEach, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { startSystemdWatchdog, notifyPath } from './systemdWatchdog';
import { createRpcMonitor } from './rpcMonitor';
import { armBootRecovery, beginBootRecovery } from './bootRecovery';
import { readBundleTreeFingerprint } from './bundleSafety';
import { linuxService, overrideName } from './serviceMaintenance';
import { getLinuxSystemdServiceFile, buildLinuxSystemdServiceContent } from './linux/install';

const temp: string[] = [];
function fixture() {
    const home = mkdtempSync(join(tmpdir(), 'agenthub-guard-'));
    temp.push(home);
    return home;
}
afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    for (const path of temp.splice(0)) rmSync(path, { recursive: true, force: true });
});

it.skipIf(!existsSync(notifyPath))(
    'only feeds systemd after a healthy local control check and stops on shutdown',
    async () => {
        vi.useFakeTimers();
        const ping = vi.fn().mockResolvedValueOnce({ ok: false }).mockResolvedValue({ ok: true });
        const notify = vi.fn();
        const env = { INVOCATION_ID: 'unit', NOTIFY_SOCKET: 'test', WATCHDOG_USEC: '180000000' };
        const stop = startSystemdWatchdog({} as any, env, ping, notify);
        await vi.advanceTimersByTimeAsync(100);
        expect(notify).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(30000);
        expect(notify).toHaveBeenCalledOnce();
        stop();
        await vi.advanceTimersByTimeAsync(60000);
        expect(notify).toHaveBeenCalledOnce();
        startSystemdWatchdog({} as any, { ...env, WATCHDOG_PID: '0' }, ping, notify);
        expect(ping).toHaveBeenCalledTimes(2);
    },
);

it('waits for every route acknowledgement and bounds silent retries', async () => {
    vi.useFakeTimers();
    const retry = vi.fn();
    const monitor = createRpcMonitor(retry);
    monitor.connected();
    monitor.sent('a');
    monitor.sent('b');
    monitor.registered('a');
    await vi.advanceTimersByTimeAsync(120000);
    expect(retry).toHaveBeenCalledTimes(4);
    expect(monitor.status()).toBe('degraded');
    monitor.registered('b');
    expect(monitor.status()).toBe('ready');
});

it.skipIf(process.platform !== 'linux')(
    'repairs a stale NVM path without replacing user environment or restarting a live daemon',
    async () => {
        const home = fixture();
        const file = getLinuxSystemdServiceFile(home);
        mkdirSync(join(home, '.config/systemd/user'), { recursive: true });
        const old = buildLinuxSystemdServiceContent({
            nodeExec: '/missing/node',
            entrypoint: '/old/agenthub/dist/index.mjs',
            homeDir: home,
        });
        writeFileSync(file, old);
        writeFileSync(
            join(home, 'systemctl'),
            '#!/bin/sh\necho "$@" >> "$HOME/calls"\nif [ "$2" = show ];then printf "MainPID=42\\nLoadState=loaded\\nUnitFileState=enabled\\nActiveState=active\\nFragmentPath=%s\\n" "$HOME/.config/systemd/user/agenthub-daemon.service"; fi\n',
            { mode: 0o700 },
        );
        vi.stubEnv('HOME', home);
        vi.stubEnv('PATH', home);
        const service = linuxService(home, '/new/agenthub/dist/index.mjs');
        expect(service.configDrift).toBe(true);
        await service.apply('refresh');
        expect(readFileSync(file, 'utf8')).toBe(old);
        expect(readFileSync(join(file + '.d', overrideName), 'utf8')).toContain('/new/agenthub/dist/index.mjs');
        expect(readFileSync(join(home, 'calls'), 'utf8')).not.toContain('restart');
    },
);

async function upgrade() {
    const home = fixture(),
        dist = join(home, 'dist'),
        backup = join(home, 'daemon.bundle.previous');
    mkdirSync(dist);
    mkdirSync(backup);
    writeFileSync(join(backup, 'index.mjs'), "console.log('old')");
    writeFileSync(join(dist, 'index.mjs'), "console.log('new')");
    const previous = (await readBundleTreeFingerprint(backup)).sha256;
    await armBootRecovery(home, dist, previous);
    return { home, dist, backup };
}
it('restores the known good snapshot only after two failed starts of the exact candidate', async () => {
    const { home, dist } = await upgrade();
    expect((await beginBootRecovery(home, dist)).restored).toBe(false);
    expect((await beginBootRecovery(home, dist)).restored).toBe(false);
    expect((await beginBootRecovery(home, dist)).restored).toBe(true);
    expect(readFileSync(join(dist, 'index.mjs'), 'utf8')).toContain('old');
    expect((await beginBootRecovery(home, dist)).restored).toBe(false);
});
it('does not roll back a confirmed, superseded, or tampered update', async () => {
    for (const reason of ['confirmed', 'superseded', 'tampered']) {
        const { home, dist, backup } = await upgrade();
        const boot = await beginBootRecovery(home, dist);
        if (reason === 'confirmed') await boot.confirm();
        else writeFileSync(join(reason === 'superseded' ? dist : backup, 'index.mjs'), "console.log('changed')");
        await beginBootRecovery(home, dist);
        expect((await beginBootRecovery(home, dist)).restored).toBe(false);
        expect(readFileSync(join(dist, 'index.mjs'), 'utf8')).not.toContain('old');
    }
});

it('returns failure for unexpected shutdown so the OS can restart a crashed daemon', async () => {
    const { daemonExitCode } = await import('./restartPolicy');
    expect(daemonExitCode('exception')).toBe(1);
    for (const reason of ['os-signal', 'agenthub-app', 'agenthub-cli'] as const)
        expect(daemonExitCode(reason)).toBe(0);
});
