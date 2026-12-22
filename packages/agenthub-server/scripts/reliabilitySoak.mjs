// Linux integration test. The only unit ever signalled here is the randomly
// named transient user unit created by this test, with its own private HOME.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

export function transientService() {
    const unit = 'agenthub-soak-' + randomUUID() + '.service';
    let started = false;
    const ctl = (...args) => execFileSync('systemctl', ['--user', ...args, unit],
        { encoding: 'utf8', timeout: 20000, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    const value = name => Number(ctl('show', '-p', name, '--value'));
    return {
        start(env, cwd, bundled) {
            const entry = bundled ? ['dist/index.mjs'] : ['--import', 'tsx', 'src/index.ts'];
            if (bundled) assert(existsSync(join(cwd, entry[0])), 'Build the isolated CLI bundle first');
            // Preserve systemd's own notify channel, never user credentials.
            const pass = ['NOTIFY_SOCKET', 'WATCHDOG_USEC', 'WATCHDOG_PID', 'INVOCATION_ID', 'SYSTEMD_EXEC_PID'];
            const command = 'exec /usr/bin/env -i ' + pass.map(k => k + '="$' + k + '"').join(' ') + ' "$@"';
            execFileSync('systemd-run', [
                '--user', '--quiet', '--collect', '--unit=' + unit, '--working-directory=' + cwd,
                '-p', 'Restart=on-failure', '-p', 'RestartSec=5', '-p', 'KillMode=process',
                '-p', 'WatchdogSec=30', '-p', 'WatchdogSignal=SIGTERM', '-p', 'NotifyAccess=all',
                '-p', 'TimeoutAbortSec=6', '-p', 'TimeoutStopSec=10',
                '-p', 'StandardOutput=null', '-p', 'StandardError=null',
                '/bin/sh', '-c', command, 'soak',
                ...Object.entries(env).filter(([k]) => !k.includes('SECRET')).map(([k,v]) => k + '=' + v),
                process.execPath, ...entry, 'daemon', 'start-sync',
            ], { timeout: 10000 });
            started = true;
        },
        get pid() { return value('MainPID'); },
        get restarts() { return value('NRestarts'); },
        fault(signal) {
            assert(started && ['SIGSTOP','SIGKILL'].includes(signal));
            ctl('kill', '--kill-whom=main', '--signal=' + signal);
        },
        stop() {
            if (!started) return;
            if (ctl('show', '-p', 'LoadState', '--value') !== 'not-found') ctl('stop');
            started = false;
        },
    };
}

export async function soak({ bundled, steady, asymmetric, seconds, service, env, cwd, devices, connect, sid, control,
    startRelay, until, state, verify, check, network, replicaUrl, url, http, encrypt, nativeWorkload }) {
    await startRelay();
    service.start(env, cwd, bundled);
    // Never probe through a client that the churn loop deliberately closes.
    const observer = await connect('probe', undefined, replicaUrl);
    const ready = async (old = 0) => {
        await until('supervised daemon', () => {
            const snapshot = state();
            return snapshot?.pid && snapshot.pid !== old && snapshot.pid === service.pid && snapshot.transportHealth === 'ready';
        }, 65000);
        await verify(observer);
        return service.pid;
    };
    let pid = await ready();
    const native = await nativeWorkload?.();
    let restarting = false;
    let inFlightInput;
    let stopped = false;
    const initial = await control(devices[0], 'claim', sid);
    assert.equal(initial.result, 'granted');
    const contested = (await http('/v1/sessions', { tag: 'contested', metadata: encrypt({}) })).session.id;
    const runner = await connect(undefined, { clientType: 'session-scoped', sessionId: sid });
    const start = Date.now();
    let rounds = 0, injected = 0, writes = 0, checked = 0;
    const samples = [];
    const cycles = Math.max(1, Math.floor(seconds / 600));
    const faults = steady ? [] : Array.from({length:cycles}, () => asymmetric
        ? ['uplink', 'downlink', 'blackhole', 'reset']
        : ['SIGKILL', 'blackhole', 'SIGSTOP', 'reset', 'SIGKILL']).flat();
    const memory = target => ({
        fd: readdirSync('/proc/' + target + '/fd').length,
        rss: Number(readFileSync('/proc/' + target + '/status', 'utf8').match(/VmRSS:\s+(\d+)/)[1]),
    });
    const latencies = { normal: [], slow: [], claims: [] };
    const exercise = async () => {
        while (!stopped && Date.now() - start < seconds * 1000) {
            assert(runner.connected);
            runner.emit('session-alive', { sid, time: Date.now(), thinking: rounds % 20 < 10 });
            if (rounds % 10 === 0) {
                const row = (await http('/v1/sessions/' + sid)).session;
                assert(row.active && Date.now() - row.activeAt < 50000);
            }
            const index = rounds % devices.length;
            devices[index].close();
            devices[index] = await connect('device-' + index, undefined, rounds % 3 ? url : replicaUrl);
            const current = await control(devices[0], 'get', sid);
            assert.equal(current.activeDeviceId, 'device-0');
            assert.equal(current.controlEpoch, initial.controlEpoch);
            const claimStart = performance.now();
            const claims = await Promise.all(devices.map(s => control(s, 'claim', contested)));
            latencies.claims.push(performance.now() - claimStart);
            const winners = claims.filter(c => c.result === 'granted');
            assert.equal(winners.length, 1);
            const winner = devices[claims.indexOf(winners[0])];
            assert.equal((await control(winner, 'release', contested, winners[0].controlEpoch)).result, 'released');
            if (rounds % 4 === 0) {
                if (native && !restarting) {
                    inFlightInput = native.input();
                    await inFlightInput;
                    inFlightInput = undefined;
                }
                const messages = [{ localId: randomUUID(), content: encrypt({ rounds }) }];
                const path = '/v3/sessions/' + sid + '/messages';
                const acks = await Promise.all([url, replicaUrl].map(target => http(path, { messages }, target)));
                assert.equal(acks[0].messages[0].id, acks[1].messages[0].id);
                assert.equal(acks[0].messages[0].seq, ++writes);
            }
            rounds++;
            if (rounds % 25 === 0) console.log('SOAK concurrent rounds', rounds, 'confirmed messages', writes);
            await sleep(1800);
        }
    };
    const disturb = async () => {
        while (!stopped && Date.now() - start < seconds * 1000) {
            const elapsed = (Date.now() - start) / 1000;
            if (injected < faults.length && elapsed > 10 + injected * (seconds - 40) / faults.length) {
                const fault = faults[injected++];
                network('normal');
                await check('fault ' + fault, async () => {
                    if (fault.startsWith('SIG')) {
                        const count = service.restarts;
                        service.fault(fault);
                        pid = await ready(pid);
                        assert.equal(service.restarts, count + 1);
                        if (native) {
                            restarting = true;
                            try {
                                await inFlightInput;
                                await native.restart();
                            } finally { restarting = false; }
                        }
                    } else {
                        const before = state().heartbeatAt;
                        const faultStart = performance.now();
                        network(fault);
                        try {
                            await until('transport offline', () => state()?.transportHealth === 'offline', 85000);
                            const detectionMs = Math.round(performance.now() - faultStart);
                            console.log('SOAK detected', fault, detectionMs, 'ms');
                            await sleep(5000);
                            assert(state().heartbeatAt > before);
                        } finally { network('normal'); }
                        assert.equal(await ready(), pid);
                    }
                });
            }
            const mode = checked % 2 ? 'normal' : 'slow';
            network(mode);
            const rpcStart = performance.now();
            await verify(observer);
            latencies[mode].push(performance.now() - rpcStart);
            checked++;
            const sample = { ...memory(pid), runner: native ? memory(native.pid) : undefined };
            samples.push(sample);
            if (checked % 5 === 1) console.log('SOAK', Math.round((Date.now() - start) / 1000), 's',
                JSON.stringify({ rounds, writes, checked, injected, ...sample }));
            await sleep(3000);
        }
    };
    const watch = operation => operation.catch(error => {
        stopped = true;
        console.error('SOAK stopped', { rounds, checked, injected, line: String(error.stack).match(/reliabilitySoak\.mjs:\d+/)?.[0] });
        throw error;
    });
    const results = await Promise.allSettled([watch(exercise()), watch(disturb())]);
    for (const result of results) if (result.status === 'rejected') throw result.reason;
    network("normal");
    await native?.finish();
    assert.equal(injected, faults.length);
    assert(rounds >= seconds / 3 && checked >= 5, 'insufficient sustained samples');
    assert.equal(service.restarts, faults.filter(f => f.startsWith('SIG')).length);
    assert.equal(service.pid, pid);
    const end = await runner.timeout(10000).emitWithAck('session-end', { sid, time: Date.now() });
    assert.equal(end.result, 'success');
    await sleep(5500);
    const ended = (await http('/v1/sessions/' + sid)).session;
    assert.equal(ended.active, false);
    assert.equal(ended.thinking, false);
    const stored = [];
    while (stored.length < writes) {
        const page = await http('/v3/sessions/' + sid + '/messages?limit=100&after_seq=' + stored.length);
        assert(page.messages.length > 0);
        stored.push(...page.messages);
    }
    assert.equal(stored.length, writes);
    assert.equal(new Set(stored.map(m => m.id)).size, stored.length);
    for (const [name, values] of Object.entries(latencies)) {
        values.sort((a, b) => a - b);
        const at = q => Math.round(values[Math.ceil(values.length * q) - 1]);
        console.log('SOAK latency ms', name, JSON.stringify({ n: values.length, p50: at(.5), p95: at(.95), p99: at(.99), max: at(1) }));
    }
    console.log('SOAK totals', JSON.stringify({ rounds, writes, checked, restarts: service.restarts,
        maxFD: Math.max(...samples.map(s => s.fd)), peakRSSKiB: Math.max(...samples.map(s => s.rss)) }));
}
