import { exec } from 'node:child_process';

type Probe = {
    path: string;
    started: number;
    lifetime: number;
    result: Promise<string | undefined>;
};

let lastProbe: Probe | undefined;

// Both the catalog and the app-server handshake inspect the same executable.
// Keep the fixed command compatible with npm's Windows .cmd shim.
export function readCodexCliVersion(): Promise<string | undefined> {
    const path = process.env.PATH ?? '';
    const started = Date.now();
    if (lastProbe?.path === path && started >= lastProbe.started &&
        started - lastProbe.started < lastProbe.lifetime) return lastProbe.result;

    const result = new Promise<string | undefined>(resolve => {
        exec('codex --version', { timeout: 3000, maxBuffer: 16384, windowsHide: true, encoding: 'utf8' },
            (error, stdout) => resolve(error ? undefined : stdout.trim() || undefined));
    }).catch(() => undefined);
    const probe = { path, started, lifetime: 30_000, result };
    lastProbe = probe;
    void result.then(version => {
        if (!version) probe.lifetime = 3000;
    });
    return result;
}
