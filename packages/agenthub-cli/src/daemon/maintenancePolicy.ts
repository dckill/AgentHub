export type RepairMode = 'inspect' | 'auto' | 'fix' | 'restart';
export type ServiceAction = 'install' | 'refresh' | 'enable' | 'start' | 'restart';
export interface ServiceSnapshot {
    authenticated: boolean;
    isolated: boolean;
    installed: boolean;
    enabled: boolean;
    managed: boolean;
    optedOut: boolean;
    running: boolean;
    healthy: boolean;
    owner: 'none' | 'same' | 'other';
    stale: boolean;
    outdated: boolean;
    configDrift: boolean;
    windowsTaskRunning?: boolean;
    pathChanged?: boolean;
    runnerCount?: number;
}

export function planRepair(state: ServiceSnapshot, mode: RepairMode): ServiceAction[] {
    if (mode === 'inspect' || !state.authenticated || state.isolated) return [];
    if (mode === 'auto' && (state.optedOut || (state.installed && !state.enabled))) return [];
    // A scheduled PowerShell task owns the Node child indirectly. Repair settings only.
    if (state.owner === 'other') {
        return state.windowsTaskRunning && state.installed && state.managed && state.enabled && state.configDrift
            ? ['refresh'] : [];
    }
    if (!state.installed) return state.running || state.owner !== 'none' ? [] : ['install'];
    if (!state.managed) return [];
    const actions: ServiceAction[] = [];
    if (state.configDrift) actions.push('refresh');
    if (!state.enabled) actions.push('enable');
    if (!state.running && state.owner === 'none') actions.push('start');
    const idleMove = state.pathChanged && state.healthy && state.runnerCount === 0;
    if ((mode === 'restart' || idleMove) && state.running && state.owner === 'same') actions.push('restart');
    return actions;
}

export async function probeControl(
    state: { httpPort: number; controlToken?: string; ownerNonce?: string },
    request: typeof fetch = fetch,
): Promise<{ ok: boolean; runners: number; transport?: string }> {
    const { httpPort, controlToken, ownerNonce } = state;
    const failed = { ok: false, runners: 0 };
    if (!Number.isInteger(httpPort) || httpPort < 1 || httpPort > 65535 || !controlToken || !ownerNonce)
        return failed;
    try {
        const response = await request('http://127.0.0.1:' + httpPort + '/list', {
            method: 'POST',
            headers: { Authorization: 'Bearer ' + controlToken, 'Content-Type': 'application/json' },
            body: '{}',
            redirect: 'error',
            signal: AbortSignal.timeout(2000),
        });
        if (!response.ok || response.headers.get('x-agenthub-owner-nonce') !== ownerNonce) return failed;
        const body = (await response.json()) as { children?: unknown[] };
        if (!Array.isArray(body.children)) return failed;
        const transport = response.headers.get('x-agenthub-transport');
        return { ok: true, runners: body.children.length, ...(transport ? { transport } : {}) };
    } catch {
        return failed;
    }
}
