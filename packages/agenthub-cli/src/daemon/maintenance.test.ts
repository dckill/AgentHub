import { describe, expect, it, vi } from 'vitest';
import { buildLinuxSystemdServiceContent } from './linux/install';
import { planRepair, probeControl, type ServiceSnapshot } from './maintenancePolicy';
import { createRpcMonitor } from './rpcMonitor';
import { createRequire } from 'node:module';
const { eligible } = createRequire(import.meta.url)('../../scripts/postinstall.cjs');

const healthy: ServiceSnapshot = {
    authenticated: true,
    isolated: false,
    installed: true,
    enabled: true,
    managed: true,
    running: true,
    healthy: true,
    owner: 'same',
    stale: false,
    outdated: false,
    configDrift: false,
    optedOut: false,
};
describe('global installation boundaries', () => {
    const env = { npm_config_global: 'true', npm_command: 'install', npm_config_prefix: '/opt/npm' };
    const root = '/opt/npm/lib/node_modules/@artsum/agenthub';
    it('only runs maintenance in the actual global package for an ordinary user', () => {
        expect(eligible(env, root, 'linux', 1000)).toBe(true);
        for (const patch of [
            { npm_config_global: 'false' },
            { CI: 'true' },
            { AGENTHUB_HOME_DIR: '/tmp/x' },
            { AGENTHUB_SKIP_MAINTENANCE: '1' },
            { AGENTHUB_VARIANT: 'dev' },
            { npm_command: 'pack' },
        ]) {
            expect(eligible({ ...env, ...patch }, root, 'linux', 1000)).toBe(false);
        }
        expect(eligible(env, root, 'linux', 0)).toBe(false);
        expect(eligible(env, '/repo/packages/agenthub-cli', 'linux', 1000)).toBe(false);
    });
});
describe('service repair', () => {
    const missing = {
        ...healthy,
        installed: false,
        enabled: false,
        running: false,
        healthy: false,
        owner: 'none' as const,
    };
    it('only provisions authenticated machines and honors uninstall', () => {
        expect(planRepair(missing, 'auto')).toEqual(['install']);
        for (const patch of [
            { authenticated: false },
            { optedOut: true },
            { isolated: true },
            { owner: 'other' as const },
        ])
            expect(planRepair({ ...missing, ...patch }, 'auto')).toEqual([]);
        expect(planRepair({ ...missing, optedOut: true }, 'fix')).toEqual(['install']);
    });
    it('avoids duplicate starts and leaves custom or explicitly disabled services alone', () => {
        expect(planRepair(healthy, 'auto')).toEqual([]);
        expect(planRepair(healthy, 'restart')).toEqual(['restart']);
        expect(planRepair({ ...healthy, managed: false, configDrift: true }, 'fix')).toEqual([]);
        expect(planRepair({ ...healthy, owner: 'other', stale: true, healthy: false }, 'restart')).toEqual([]);
        expect(planRepair({ ...healthy, enabled: false }, 'auto')).toEqual([]);
        expect(planRepair({ ...missing, installed: true, enabled: true }, 'auto')).toEqual(['start']);
        expect(planRepair({ ...missing, installed: true, configDrift: true }, 'fix')).toEqual([
            'refresh',
            'enable',
            'start',
        ]);
    });
    it('waits for the normal hot upgrade and requires explicit restart for an active service', () => {
        expect(planRepair({ ...healthy, outdated: true }, 'auto')).toEqual([]);
        expect(planRepair({ ...healthy, stale: true, healthy: false }, 'fix')).toEqual([]);
        expect(planRepair({ ...healthy, stale: true, healthy: false }, 'restart')).toEqual(['restart']);
        expect(planRepair({ ...healthy, configDrift: true }, 'fix')).toEqual(['refresh']);
    });
    it('quotes paths and escapes systemd specifiers, rejects newlines', () => {
        const values = {
            nodeExec: '/opt/Node Js/node',
            entrypoint: '/host/%n/$cli/index.mjs',
            homeDir: '/home/a b',
        };
        const unit = buildLinuxSystemdServiceContent(values);
        expect(unit).toContain('"/opt/Node Js/node"');
        expect(unit).toContain('%%n/$$cli');
        expect(unit).toContain('Environment="HOME=/home/a b"');
        expect(() => buildLinuxSystemdServiceContent({ ...values, nodeExec: 'x\nExecStart=y' })).toThrow();
    });
    it('distinguishes an authenticated RPC reply from PID liveness, redirections and wrong owners', async () => {
        const state = { httpPort: 1234, controlToken: 'secret', ownerNonce: 'owner' };
        const request = vi
            .fn()
            .mockResolvedValueOnce(
                Response.json({ children: [{ pid: 9 }] }, { headers: { 'x-agenthub-owner-nonce': 'owner' } }),
            )
            .mockResolvedValueOnce(
                Response.json({ children: [] }, { headers: { 'x-agenthub-owner-nonce': 'other' } }),
            )
            .mockRejectedValueOnce(new Error('deadline'));
        expect(await probeControl(state, request)).toEqual({ ok: true, runners: 1 });
        expect(request.mock.calls[0][1].redirect).toBe('error');
        expect((await probeControl(state, request)).ok).toBe(false);
        expect((await probeControl(state, request)).ok).toBe(false);
        expect((await probeControl({ ...state, httpPort: 0 }, request)).ok).toBe(false);
        expect(request).toHaveBeenCalledTimes(3);
    });
});
it('bounds RPC re-registration per connection, backs off and cancels on disconnect', async () => {
    vi.useFakeTimers();
    try {
        const retry = vi.fn();
        const monitor = createRpcMonitor(retry);
        monitor.connected();
        monitor.failed({ type: 'register', superseded: true });
        expect(monitor.status()).toBe('pending');
        for (let i = 0; i < 10; i++) monitor.failed({ type: 'register' });
        await vi.advanceTimersByTimeAsync(2500);
        expect(retry).toHaveBeenCalledOnce();
        monitor.disconnected();
        await vi.advanceTimersByTimeAsync(120000);
        expect(retry).toHaveBeenCalledOnce();
        monitor.connected();
        monitor.registered();
        expect(monitor.status()).toBe('ready');
        await vi.advanceTimersByTimeAsync(120000);
        expect(retry).toHaveBeenCalledOnce();
    } finally {
        vi.useRealTimers();
    }
});

it('never points an isolated runner directly at the login service', async () => {
    const { isSystemdDaemonInstalled } = await import('./systemdSupervisor');
    const options = { platform: 'linux' as const, homeDir: '/home/me', exists: () => true };
    vi.stubEnv('AGENTHUB_HOME_DIR', '/tmp/test-only');
    try {
        expect(isSystemdDaemonInstalled(options)).toBe(false);
    } finally {
        vi.unstubAllEnvs();
    }
});

it('restores a changed Node service path automatically only if the verified daemon has no sessions', () => {
    const moved = { ...healthy, configDrift: true, pathChanged: true, runnerCount: 0 };
    expect(planRepair(moved, 'auto')).toEqual(['refresh', 'restart']);
    expect(planRepair({ ...moved, runnerCount: 1 }, 'auto')).toEqual(['refresh']);
    expect(planRepair({ ...moved, healthy: false }, 'auto')).toEqual(['refresh']);
});

it('detects Windows global npm location and skips ordinary local dependency installs', () => {
    const path = 'C:/users/person/npm/node_modules/@artsum/agenthub';
    expect(
        eligible(
            {
                npm_config_location: 'global',
                npm_config_global_prefix: 'C:/users/person/npm',
                npm_command: 'install',
            },
            path,
            'win32',
        ),
    ).toBe(true);
    expect(
        eligible(
            {
                npm_config_location: 'project',
                npm_config_global_prefix: 'C:/users/person/npm',
                npm_command: 'install',
            },
            path,
            'win32',
        ),
    ).toBe(false);
});

it('does not claim that an API operation succeeded just because the PID exists', async () => {
    const response = vi
        .fn()
        .mockResolvedValue(
            Response.json({ error: 'unavailable' }, { headers: { 'x-agenthub-owner-nonce': 'x' } }),
        );
    expect((await probeControl({ httpPort: 80, controlToken: 'x', ownerNonce: 'x' }, response)).ok).toBe(false);
});

it('repairs battery policy even when Task Scheduler owns a PowerShell wrapper, without restarting sessions', () => {
    const task = { ...healthy, owner: 'other' as const, windowsTaskRunning: true, configDrift: true, runnerCount: 2 };
    expect(planRepair(task, 'auto')).toEqual(['refresh']);
    expect(planRepair({ ...task, optedOut: true }, 'auto')).toEqual([]);
    expect(planRepair({ ...task, managed: false }, 'auto')).toEqual([]);
    expect(planRepair({ ...task, enabled: false }, 'auto')).toEqual([]);
    expect(planRepair({ ...task, running: false, windowsTaskRunning: false, owner: 'none' }, 'auto')).toEqual(['refresh', 'start']);
});

it('accepts a global NVM installation behind a Windows junction only when the physical locations match', () => {
    const env = { npm_config_global: 'true', npm_command: 'install', npm_config_prefix: 'C:/Program Files/nodejs' };
    const root = 'C:\\Users\\dev\\nvm\\v24\\node_modules\\@artsum\\agenthub';
    const real = (p: string) => p.replace('C:\\Program Files\\nodejs', 'C:\\Users\\dev\\nvm\\v24');
    expect(eligible(env, root, 'win32', undefined, real)).toBe(true);
    expect(eligible(env, 'C:/other', 'win32', undefined, real)).toBe(false);
});
