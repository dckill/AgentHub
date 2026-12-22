// Run from the workspace with node packages/agenthub-server/scripts/reliabilityStress.mjs.
// No inherited credentials, external targets, live provider calls or global CLI installation.
import { transientService, soak } from './reliabilitySoak.mjs';
import { Transform } from 'node:stream';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { spawn, execFileSync } from 'node:child_process';
import { readdirSync, mkdtempSync, readFileSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { createServer, createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import nacl from 'tweetnacl';
import { io } from 'socket.io-client';
import { createRpcRequestEnvelope, getRpcRoute, serializeRpcRequestEnvelope, parseRpcResponseEnvelopeWire } from '@artsum/agenthub-wire';

const serverDir = fileURLToPath(new URL('../', import.meta.url));
const cliDir = join(serverDir, '../agenthub-cli');
const root = mkdtempSync(join(tmpdir(), 'agenthub-reliability-'));
const home = join(root, 'daemon');
const processes = new Set();
const clients = new Set();
const key = randomBytes(32);
const failures = [];
const cluster = process.argv.includes('--cluster');
const containers = [];
const service = transientService();
const soakSeconds = Number(process.argv.find(arg => arg.startsWith('--soak='))?.slice(7) ?? 0);
assert(Number.isInteger(soakSeconds) && (soakSeconds === 0 || soakSeconds >= 240));
async function freePort() {
    const endpoint = createServer();
    await new Promise((resolve, reject) => endpoint.once('error', reject).listen(0, '127.0.0.1', resolve));
    const port = endpoint.address().port;
    await new Promise(resolve => endpoint.close(resolve));
    return port;
}
const port = await freePort();
const url = 'http://127.0.0.1:' + port;
const env = {
    PATH: '/usr/bin:/bin', HOME: root, TMPDIR: root, NODE_ENV: 'test',
    DATA_DIR: join(root, 'server'), DB_PROVIDER: 'pglite', METRICS_ENABLED: 'false',
    PORT: String(port), AGENTHUB_LOOPBACK_ONLY: '1', AGENTHUB_MASTER_SECRET: randomBytes(32).toString('hex'),
    AGENTHUB_HOME_DIR: home, AGENTHUB_SERVER_URL: url, AGENTHUB_DISABLE_CAFFEINATE: '1',
    AGENTHUB_CLI_REGISTRY_URL: url + '/unused', AGENTHUB_DAEMON_HEARTBEAT_INTERVAL: '1000',
};
let token, backend, replica, replicaUrl, daemon;
// 'test' disables the real activity-cache batch and cleanup timers.
const serverEnv = { ...env, NODE_ENV: 'development' };
// Only the isolated daemon uses this relay. The app sockets and servers stay
// connected when it is down. No host firewall or interface changes.
const links = new Set();
let blocked = false;
let impairment = 'normal';
function network(mode) {
    impairment = mode;
    blocked = mode === 'reset';
    if (blocked) for (const close of links) close();
}
function impairedStream(direction) {
    return new Transform({
        transform(data, _, done) {
            if (impairment === 'blackhole' || impairment === direction) return done();
            if (impairment === 'slow') return setTimeout(done, 80 + Math.random() * 140, null, data);
            done(null, data);
        },
    });
}
const relay = createServer(client => {
    if (blocked) return client.destroy();
    const upstream = createConnection(port, '127.0.0.1');
    const close = () => {
        links.delete(close);
        client.destroy();
        upstream.destroy();
    };
    links.add(close);
    for (const stream of [client, upstream]) stream.on('error', close).on('close', close);
    client.pipe(impairedStream('uplink')).pipe(upstream);
    upstream.pipe(impairedStream('downlink')).pipe(client);
});
async function startRelay() {
    await new Promise((resolve, reject) => relay.once('error', reject).listen(0, '127.0.0.1', resolve));
    env.AGENTHUB_SERVER_URL = 'http://127.0.0.1:' + relay.address().port;
}
function docker(args, options = {}) {
    return execFileSync('docker', ['--host', 'unix:///var/run/docker.sock', ...args], {
        env: { PATH: env.PATH, HOME: root }, encoding: 'utf8', timeout: 30000,
        stdio: ['pipe', 'pipe', 'pipe'], ...options,
    }).trim();
}
async function startClusterStorage() {
    const password = randomBytes(24).toString('hex');
    const launch = (port, ...args) => {
        const id = docker(['run', '--pull=never', '--rm', '-d', '-p', '127.0.0.1::' + port, ...args],
            { env: { PATH: env.PATH, HOME: root, POSTGRES_PASSWORD: password } });
        containers.push(id);
        return [id, Number(docker(['port', id, port + '/tcp']).split(':').pop())];
    };
    const [db, postgresPort] = launch(5432, '-e', 'POSTGRES_PASSWORD', 'postgres:16-alpine');
    const [, redisPort] = launch(6379, 'redis:7.4-alpine', 'redis-server', '--save', '', '--appendonly', 'no');
    await until('isolated Postgres', () => {
        try { docker(['exec', db, 'pg_isready', '-h', '127.0.0.1', '-U', 'postgres']); return true; }
        catch { return false; }
    });
    const migrations = join(serverDir, 'prisma/migrations');
    const input = readdirSync(migrations, { withFileTypes: true }).filter(d => d.isDirectory())
        .map(d => d.name).sort().map(dir => readFileSync(join(migrations, dir, 'migration.sql'), 'utf8')).join('\n');
    docker(['exec', '-i', db, 'psql', '-U', 'postgres', '-v', 'ON_ERROR_STOP=1'], { input });
    Object.assign(serverEnv, {
        DB_PROVIDER: 'postgres', DATABASE_URL: `postgresql://postgres:${password}@127.0.0.1:${postgresPort}/postgres`,
        REDIS_URL: `redis://127.0.0.1:${redisPort}`,
    });
}
function start(cwd, ...args) {
    const stdio = ['ignore', 'pipe', 'pipe'];
    if (args[0]?.endsWith('reliabilitySession.mjs')) stdio.push('ipc');
    const child = spawn(process.execPath, ['--import', 'tsx', ...args], {
        cwd, env: cwd === serverDir ? serverEnv : env, stdio,
    });
    processes.add(child);
    child.stdout.resume();
    // Extract only error classes, never raw logs or secrets.
    child.stderr.on('data', data => {
        const code = data.toString().match(/\b(ERR_[A-Z_]+|E[A-Z]{3,}|\w+Error)\b/)?.[0];
        if (code) child.lastError = code;
    });
    child.done = new Promise(resolve => child.once('exit', code => { processes.delete(child); resolve(code); }));
    return child;
}
async function stop(child, signal = 'SIGTERM') {
    if (!processes.has(child)) return;
    child.kill(signal);
    const limit = setTimeout(() => child.kill('SIGKILL'), 10000);
    try { await child.done; } finally { clearTimeout(limit); }
}
async function cleanup() {
    service.stop();
    for (const socket of clients) socket.close();
    await Promise.all([...processes].map(child => stop(child)));
    for (const close of links) close();
    if (relay.listening) await new Promise(resolve => relay.close(resolve));
    for (const id of containers.splice(0)) docker(['rm', '-f', id]);
    rmSync(root, { recursive: true, force: true });
}
for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, async () => { await cleanup(); process.exit(1); });
async function until(label, predicate, ms = 12000) {
    const deadline = Date.now() + ms;
    do {
        if (await predicate()) return;
        await sleep(150);
    } while (Date.now() < deadline);
    throw new Error(label + ' deadline');
}
function encrypt(value) {
    const nonce = randomBytes(24);
    return Buffer.concat([nonce, nacl.secretbox(Buffer.from(JSON.stringify(value)), nonce, key)]).toString('base64');
}
async function http(path, body, target = url) {
    const response = await fetch(target + path, { method: body ? 'POST' : 'GET',
        headers: { ...(token ? { authorization: 'Bearer ' + token } : {}), ...(body ? { 'content-type': 'application/json' } : {}) },
        body: body && JSON.stringify(body), signal: AbortSignal.timeout(15000) });
    if (!response.ok) throw new Error('HTTP ' + response.status + ' ' + path);
    return response.json();
}
async function serve(port) {
    serverEnv.PORT = String(port);
    const child = start(serverDir, 'sources/standalone.ts', 'serve');
    await until('server start', async () => {
        assert(processes.has(child), 'server exited ' + child.lastError);
        try { return (await fetch('http://127.0.0.1:' + port, { signal: AbortSignal.timeout(1000) })).ok; } catch { return false; }
    }, 30000);
    return child;
}
async function boot() {
    backend = await serve(port);
    if (cluster) {
        const otherPort = await freePort();
        replica = await serve(otherPort);
        replicaUrl = 'http://127.0.0.1:' + otherPort;
    }
}
async function stopServers() {
    await Promise.all([stop(backend), stop(replica)]);
}
async function connect(deviceId, scope = { clientType: 'user-scoped' }, target = url) {
    const socket = io(target, { path: '/v1/updates', auth: { token, deviceId, ...scope },
        transports: ['websocket'], forceNew: true, reconnection: false, timeout: 6000 });
    clients.add(socket);
    socket.once('disconnect', () => clients.delete(socket));
    await new Promise((resolve, reject) => socket.once('connect', resolve).once('connect_error', reject));
    return socket;
}
const rpc = (s, event, body) => s.timeout(10000).emitWithAck(event, body);
const control = (s, op, sessionId, expectedEpoch) => rpc(s, 'session-control-' + op,
    { sessionId, deviceId: s.auth.deviceId, expectedEpoch });
async function check(label, run) {
    const t = Date.now();
    try {
        const result = await run();
        console.log('PASS', label, Date.now() - t, 'ms', result ?? '');
    } catch (error) {
        failures.push(label);
        const location = String(error.stack).match(/reliability(?:Stress|Soak)\.mjs:\d+/)?.[0];
        console.error('FAIL', label, location ?? '', String(error.message).slice(0, 160));
    }
}
function daemonState() {
    try { return JSON.parse(readFileSync(join(home, 'daemon.state.json'), 'utf8')); } catch { return null; }
}
async function startDaemon() {
    daemon = start(cliDir, 'src/index.ts', 'daemon', 'start-sync');
    await until('daemon state', async () => {
        assert(processes.has(daemon), 'daemon exited ' + daemon.lastError);
        const state = daemonState();
        return state?.pid === daemon.pid && state.heartbeatAt > 0;
    }, 20000);
}
const machineId = randomUUID();
const method = 'get-system-metrics';
async function verifyDaemon(socket) {
    await until('machine RPC registration', async () => {
        if (!soakSeconds) assert(processes.has(daemon), 'daemon exited ' + daemon.lastError);
        const result = await rpc(socket, 'rpc-presence', { method: getRpcRoute(machineId, method) });
        return result.available && daemonState()?.transportHealth === 'ready';
    }, 18000);
    const requestId = randomUUID();
    const issuedAt = Date.now();
    const request = createRpcRequestEnvelope({ scope: machineId, method, requestId, issuedAt, expiresAt: issuedAt + 30000, payload: {} });
    const answer = await rpc(socket, 'rpc-call', { method: getRpcRoute(machineId, method), params: encrypt(serializeRpcRequestEnvelope(request)) });
    assert.equal(answer.ok, true);
    const bytes = Buffer.from(answer.result, 'base64');
    const opened = nacl.secretbox.open(bytes.subarray(24), bytes.subarray(0, 24), key);
    assert(opened);
    const reply = parseRpcResponseEnvelopeWire(JSON.parse(Buffer.from(opened).toString()), {
        expectedScope: machineId, expectedMethod: method, expectedRequestId: requestId,
    });
    assert(Number.isFinite(reply.payload.sampledAt));
}
async function createAccount() {
    const pair = nacl.sign.keyPair();
    const challenge = randomBytes(32);
    return (await http('/v1/auth', {
        publicKey: Buffer.from(pair.publicKey).toString('base64'), challenge: challenge.toString('base64'),
        signature: Buffer.from(nacl.sign.detached(challenge, pair.secretKey)).toString('base64'),
    })).token;
}
// Real session client and encrypted transport with synthetic provider events.
// Stop at an acknowledged input boundary, then reuse the same session and key.
async function nativeWorkload() {
    const sid = (await http('/v1/sessions', {tag:'native',metadata:encrypt({path:root})})).session.id;
    const path = '/v1/sessions/' + sid;
    const read = async () => (await http(path)).session;
    const delivered = [];
    let peer, submitted = 0, starts = 0;
    async function launch() {
        const snapshot = await read();
        assert.equal(snapshot.seq, submitted);
        let ready = false;
        peer = start(cliDir, join(serverDir, 'scripts/reliabilitySession.mjs'));
        peer.on('message', m => { if (m.ready) ready = true; else delivered.push(m.n); });
        peer.send({sessionId:sid,seq:snapshot.seq,token,secret:key.toString('base64'),runnerEpoch:snapshot.runnerEpoch,
            metadataVersion:snapshot.metadataVersion, simulateNative:true});
        await until('runner activation', () => ready, 30000);
        assert.equal((await read()).runnerEpoch, ++starts);
    }
    async function drained() {
        await until('runner catch-up', () => delivered.length >= submitted, 45000);
        assert.equal(delivered.length, submitted);
        assert(delivered.every((n,i)=>n===i), 'runner input order changed');
    }
    await launch();
    return {
        get pid() { return peer.pid; },
        async input() {
            const id = randomUUID();
            const messages = [{localId:id,content:encrypt({role:'user',localKey:String(submitted),content:{type:'text',text:String(submitted)}})}];
            const ack = await http('/v3/sessions/' + sid + '/messages',{messages},replicaUrl);
            assert.equal(ack.messages[0].seq, ++submitted);
        },
        async restart() {
            await drained();
            await stop(peer, 'SIGKILL');
            await launch();
        },
        async finish() {
            await drained();
            peer.send({stop:true});
            await until('runner closed',()=>!processes.has(peer),30000);
            assert.equal(await peer.done,0);
            const row = await read();
            assert(!row.active && !row.thinking);
            const raw = Buffer.from(row.agentState, 'base64');
            const state = JSON.parse(Buffer.from(nacl.secretbox.open(raw.subarray(24),raw.subarray(0,24),key)).toString());
            assert.equal(state.native.phase,'offline');
            assert.equal(state.native.delivery.id,String(submitted-1));
            assert.equal(state.native.recentDeliveries.length, Math.min(12, submitted));
            assert(state.native.recentDeliveries.every((receipt, i) =>
                receipt.status === 'received' && receipt.id === String(submitted-i-1)));
            console.log('SOAK native',JSON.stringify({starts,submitted,delivered:delivered.length,stateVersion:row.agentStateVersion}));
        }
    };
}

async function sessionDelivery(sessionId) {
    const path = '/v3/sessions/' + sessionId + '/messages';
    const send = (first, count) => http(path, { messages: Array.from({ length: count }, (_, i) => ({
        localId: 'mobile-' + (first+i), content: encrypt({ role: 'user', content: { type: 'text', text: String(first + i) } }),
    })) });
    await send(-20, 20);
    const { session } = await http('/v1/sessions/' + sessionId);
    assert.equal(session.seq, 20);
    await send(0, 10); // Sent after the daemon snapshot, before runner startup.
    network('slow');
    const peer = start(cliDir, join(serverDir, 'scripts/reliabilitySession.mjs'));
    const delivered = [];
    peer.on('message', ({ n }) => delivered.push(n));
    peer.send({ sessionId, runnerEpoch: session.runnerEpoch, seq: session.seq, token, secret: key.toString('base64') });
    const expectDelivery = async count => {
        await until('runner prompt delivery ' + count, () => {
            assert(processes.has(peer), 'test runner exited ' + peer.lastError);
            return delivered.length >= count;
        }, 30000);
        assert.equal(delivered.length, count);
        assert(delivered.every((n, i) => n === i), 'missing, repeated or reordered prompt');
    };
    await expectDelivery(10);
    for (let i = 0; i < 3; i++) {
        network('reset');
        await sleep(1100);
        const first = 10 + i * 125;
        await send(first, 100);
        await send(first + 100, 20);
        network('slow');
        await sleep(2600);
        await send(first + 120, 5);
        await expectDelivery(first + 125);
    }
    network('normal');
    peer.send({ stop: true });
    await until('runner shutdown', () => !processes.has(peer));
    assert.equal(await peer.done, 0);
    assert.equal(delivered.length, 385);
    const ended = (await http('/v1/sessions/' + sessionId)).session;
    assert.equal(ended.active, false);
    assert.equal(ended.thinking, false);
}
async function lifecycleChecks(sid, create) {
    const observer = await connect('observer');
    const activity = [];
    observer.on('ephemeral', event => {
        if (event.type === 'activity' && event.id === sid) activity.push(event.active);
    });
    const scope = { clientType: 'session-scoped', sessionId: sid };
    const first = await connect(undefined, scope);
    const other = await connect(undefined, scope, replicaUrl);
    await check('no ghost heartbeat from peer replica after end', async () => {
        other.emit('session-alive', { sid, time: Date.now(), thinking: true });
        await until('first heartbeat', () => activity.at(-1) === true);
        assert.equal((await rpc(first, 'session-end', { sid, time: Date.now() })).result, 'success');
        await until('ended', () => activity.at(-1) === false);
        other.emit('session-alive', { sid, time: Date.now(), thinking: true });
        await sleep(650);
        assert.equal(activity.at(-1), false);
    });
    await check('resume on peer immediately accepts fresh heartbeat on original replica', async () => {
        const current = (await http('/v1/sessions/' + sid)).session;
        const result = await rpc(other, 'update-metadata', {
            sid, runnerEpoch: current.runnerEpoch, expectedVersion: current.metadataVersion, metadata: encrypt({ lifecycleState: 'running' }), resume: true,
        });
        assert.equal(result.result, 'success');
        await sleep(300);
        const before = activity.length;
        first.emit('session-alive', { sid, runnerEpoch: current.runnerEpoch + 1, time: Date.now(), thinking: true });
        await until('new heartbeat', () => activity.length > before && activity.at(-1), 3000);
    });
    await check('idle timeout accepts returning runner before explicit-stop window expires', async () => {
        const idle = (await create('idle')).session.id;
        assert(/^[a-z0-9]+$/.test(idle));
        // Backdate only the isolated fixture. Keep the real periodic scanner
        // and its ten-minute production threshold intact.
        docker(['exec', '-i', containers[0], 'psql', '-U', 'postgres', '-v', 'ON_ERROR_STOP=1'], {
            input: `UPDATE "Session" SET "lastActiveAt"=NOW() - INTERVAL '12 minutes' WHERE id='${idle}';`,
        });
        const read = async () => (await http('/v1/sessions/' + idle)).session;
        await until('idle timeout scan', async () => {
            await sleep(900);
            return (await read()).active === false;
        }, 75000);
        const returning = await connect(undefined, { clientType: 'session-scoped', sessionId: idle });
        returning.emit('session-alive', { sid: idle, time: Date.now(), thinking: false });
        await until('runner return', async () => (await read()).active, 5000);
    });
}
async function exercise() {
    if (cluster) await startClusterStorage();
    else {
        const migration = start(serverDir, 'sources/standalone.ts', 'migrate');
        await until('migration', () => !processes.has(migration), 30000);
        assert.equal(await migration.done, 0, 'isolated migration ' + migration.lastError);
    }
    await boot();
    token = await createAccount();
    assert(token);
    mkdirSync(home);
    writeFileSync(join(home, 'access.key'), JSON.stringify({ token, secret: key.toString('base64') }), { mode: 0o600 });
    writeFileSync(join(home, 'settings.json'), JSON.stringify({ machineId, schemaVersion: 1 }), { mode: 0o600 });
    const create = (tag, target) => http('/v1/sessions', { tag, metadata: encrypt({ path: root }) }, target);
    const sid = (await create('shared')).session.id;
    if (process.argv.includes('--lifecycle')) {
        assert(cluster, 'use --cluster for replica lifecycle checks');
        return lifecycleChecks(sid, create);
    }
    if (process.argv.includes('--archive-race')) {
        await startRelay();
        for (const withMetadata of [true, false]) {
            await check('newer archive blocks stale resume, metadata=' + withMetadata, async () => {
                const snap = (await create('race-' + withMetadata)).session;
                const path = '/v1/sessions/' + snap.id;
                const read = async () => (await http(path)).session;
                const send = () => http('/v3/sessions/' + snap.id + '/messages', { messages: Array.from({length:10}, (_,i) =>
                    ({ localId: randomUUID(), content: encrypt({role:'user',content:{type:'text',text:String(i)}}) })) });
                if (!withMetadata) await send();
                await http(path + '/archive', withMetadata ? { metadata: encrypt({path:root,lifecycleState:'archived'}),
                    expectedMetadataVersion:snap.metadataVersion } : {}, replicaUrl);
                assert.equal((await read()).active, false);
                if (withMetadata) await send();
                const peer = start(cliDir, join(serverDir, 'scripts/reliabilitySession.mjs'));
                const delivered = [];
                peer.on('message', m => delivered.push(m));
                peer.send({testStaleWrite:true,sessionId:snap.id,seq:snap.seq,token,secret:key.toString('base64'),runnerEpoch:snap.runnerEpoch});
                try {
                    await sleep(2500);
                    assert.equal((await read()).active, false, 'revived archived row');
                    assert.deepEqual(delivered,[{rejected:true}]);
                    const latest = await read();
                    const fresh = await connect(undefined, {clientType:'session-scoped', sessionId:snap.id});
                    const request = {sid:snap.id,metadata:encrypt({path:root,lifecycleState:'running'}),
                        expectedVersion:latest.metadataVersion, runnerEpoch:latest.runnerEpoch, resume:true};
                    const ack = await rpc(fresh,'update-metadata',request);
                    assert.equal(ack.result,'success');
                    assert.equal(ack.runnerEpoch, latest.runnerEpoch+1);
                    assert.equal((await read()).active,true);
                    // Lost ACK and stale termination from another replica.
                    const peerSocket = await connect(undefined, {clientType:'session-scoped',sessionId:snap.id}, replicaUrl);
                    const repeated = await rpc(peerSocket,'update-metadata',request);
                    assert.equal(repeated.result,'success');
                    assert.equal(repeated.runnerEpoch,ack.runnerEpoch);
                    const staleEnd = await rpc(peerSocket,'session-end',{sid:snap.id,time:Date.now(),runnerEpoch:snap.runnerEpoch});
                    assert.equal(staleEnd.result,'success');
                    assert.equal((await read()).active,true);
                    assert.equal((await read()).runnerEpoch,ack.runnerEpoch);
                    const stale = await rpc(fresh,'update-state',{sid:snap.id,agentState:encrypt({}),expectedVersion:latest.agentStateVersion,
                        runnerEpoch:snap.runnerEpoch});
                    assert.equal(stale.result,'stale-runner');
                    assert.equal((await read()).agentStateVersion,latest.agentStateVersion);
                } finally { await stop(peer); }
            });
        }
        return;
    }
    if (process.argv.includes('--session')) {
        await startRelay();
        return check('CLI resume snapshot + three paginated reconnects + 385 encrypted prompts once in order',
            () => sessionDelivery(sid));
    }
    const devices = await Promise.all(Array.from({ length: 16 }, (_, i) => connect('device-' + i, undefined, i % 2 ? replicaUrl : url)));
    if (soakSeconds) {
        assert(!(process.argv.includes('--steady') && process.argv.includes('--asymmetric')),
            'Choose one stability profile at a time');
        return check('sustained concurrency', () => soak({
            bundled: process.argv.includes('--bundle'),
            steady: process.argv.includes('--steady'), asymmetric: process.argv.includes('--asymmetric'),
            seconds: soakSeconds, service, env, cwd: cliDir, devices, connect, sid, control, startRelay, until,
            state: daemonState, verify: verifyDaemon, network, replicaUrl, url, http, encrypt,
            check: async (label, action) => {
                const initial = failures.length;
                await check(label, action);
                if (failures.length > initial) throw new Error('Fault recovery failed: ' + label);
            },
            nativeWorkload: process.argv.includes("--native") ? nativeWorkload : undefined,
        }));
    }
    await check('same tag concurrent create x12', async () => {
        const updates = [];
        const watch = update => { if (update.body?.t === 'new-session') updates.push(update.body.id); };
        devices[0].on('update', watch);
        const results = await Promise.allSettled(Array.from({ length: 12 }, (_, i) => create('duplicate', i % 2 ? replicaUrl : url)));
        await sleep(300);
        devices[0].off('update', watch);
        assert.equal(results.filter(r => r.status === 'fulfilled').length, 12);
        assert.equal(new Set(results.map(r => r.value.session.id)).size, 1);
        assert.equal(updates.filter(id => id === results[0].value.session.id).length, 1);
    });
    await check('concurrent first registration for one machine x12', async () => {
        const id = randomUUID();
        const results = await Promise.allSettled(Array.from({ length: 12 }, (_, i) =>
            http('/v1/machines', { id, metadata: encrypt({ i }) }, i % 2 ? replicaUrl : url)));
        assert.equal(results.filter(r => r.status === 'fulfilled').length, 12);
        assert.equal(new Set(results.map(r => r.value.machine.metadata)).size, 1);
        const other = await createAccount();
        assert(other && other !== token);
        const conflict = await fetch(url + '/v1/machines', {
            method: 'POST', headers: { authorization: 'Bearer ' + other, 'content-type': 'application/json' },
            body: JSON.stringify({ id, metadata: encrypt({ other: true }) }), signal: AbortSignal.timeout(10000),
        });
        assert.equal(conflict.status, 409);
        assert.equal((await conflict.json()).machine, undefined);
    });
    await check('16 devices competing x40, stale release rejected', async () => {
        let epoch = 0;
        for (let i = 0; i < 40; i++) {
            const claims = await Promise.all(devices.map(s => control(s, 'claim', sid)));
            const granted = claims.filter(x => x.result === 'granted');
            assert.equal(granted.length, 1);
            const winner = devices.find(s => s.auth.deviceId === granted[0].activeDeviceId);
            assert.equal(granted[0].controlEpoch, ++epoch);
            assert.equal((await control(winner, 'release', sid, epoch - 1)).result, 'occupied');
            const released = await control(winner, 'release', sid, epoch);
            assert.equal(released.result, 'released');
            assert.equal(released.controlEpoch, ++epoch);
        }
    });
    const path = '/v3/sessions/' + sid + '/messages';
    await check('16 concurrent retries x12 messages', async () => {
        const messages = Array.from({ length: 12 }, (_, n) => ({ content: encrypt({ n }), localId: randomUUID() }));
        const results = await Promise.all(devices.map((_, i) => http(path, { messages }, i % 2 ? replicaUrl : url)));
        for (const answer of results) assert.deepEqual(answer.messages, results[0].messages);
        const stored = await http(path);
        assert.equal(stored.messages.length, 12);
        assert.equal(new Set(stored.messages.map(m => m.seq)).size, 12);
    });
    const preserved = (await create('preserved')).session.id;
    const preservedOwner = await control(devices[1], 'claim', preserved);
    assert.equal(preservedOwner.result, 'granted');
    await check('observer without device id cannot overwrite owned session', async () => {
        const legacy = await connect(undefined);
        const session = (await http('/v1/sessions/' + preserved)).session;
        const answer = await rpc(legacy, 'update-metadata', {
            sid: preserved, metadata: encrypt({ title: 'stale' }), expectedVersion: session.metadataVersion,
        });
        legacy.close();
        assert.equal(answer.result, 'control-denied');
    });
    await check('concurrent metadata and agent state conflicts return winning revision', async () => {
        for (const [event, field] of [['update-metadata', 'metadata'], ['update-state', 'agentState']]) {
            const session = (await http('/v1/sessions/' + sid)).session;
            const expectedVersion = session[field + 'Version'];
            const answers = await Promise.all(devices.map((s, n) => rpc(s, event, {
                sid, [field]: encrypt({ n }), expectedVersion,
            })));
            const won = answers.filter(x => x.result === 'success');
            assert.equal(won.length, 1);
            assert.equal(answers.filter(x => x.result === 'version-mismatch').length, devices.length - 1);
            assert(answers.every(x => x.version === expectedVersion + 1 && x[field] === won[0][field]), field);
        }
    });
    await check('runner end, resume and delayed end replay x10', async () => {
        const scope = { clientType: 'session-scoped', sessionId: sid };
        const read = async () => (await http('/v1/sessions/' + sid)).session;
        for (let i = 0; i < 10; i++) {
            const old = await connect(undefined, scope);
            const end = { sid, runnerEpoch: (await read()).runnerEpoch, time: Date.now() };
            assert.equal((await rpc(old, 'session-end', end)).result, 'success');
            const stopped = await read();
            assert.equal(stopped.active, false);
            assert.equal(stopped.thinking, false);
            const fresh = await connect(undefined, scope);
            const update = { sid, runnerEpoch: stopped.runnerEpoch, expectedVersion: stopped.metadataVersion, metadata: encrypt({ i }), resume: true };
            assert.equal((await rpc(fresh, 'update-metadata', update)).result, 'success');
            assert.equal((await rpc(old, 'session-end', end)).result, 'success');
            assert.equal((await read()).active, true);
            old.close();
            fresh.close();
        }
    });
    const owner = await control(devices[0], 'claim', sid);
    await check('short disconnects x12 preserve epoch', async () => {
        for (let i = 0; i < 12; i++) {
            devices[0].close();
            devices[0] = await connect('device-0', undefined, i % 2 ? url : replicaUrl);
        }
        await sleep(5500);
        const state = await control(devices[0], 'get', sid);
        assert.equal(state.activeDeviceId, 'device-0');
        assert.equal(state.controlEpoch, owner.controlEpoch);
    });
    await stopServers();
    await startRelay();
    await startDaemon();
    await sleep(1400);
    await boot();
    const next = await connect('next');
    const returning = await connect('device-1', undefined, replicaUrl);
    await Promise.all([
        check('offline first boot self-heals and completes encrypted RPC', () => verifyDaemon(next)),
        check('returning owner retains control and epoch across restart', async () => {
            await sleep(6500);
            const state = await control(returning, 'get', preserved);
            assert.equal(state.activeDeviceId, 'device-1');
            assert.equal(state.controlEpoch, preservedOwner.controlEpoch);
        }),
        check('server restart releases orphaned owner', async () => {
            await sleep(6500);
            assert.equal((await control(next, 'claim', sid)).result, 'granted');
            assert.equal((await http(path)).messages.length, 12);
        }),
    ]);
    await check('network partition x3, heartbeat survives and RPC recovers on original PID', async () => {
        for (let i = 0; i < 3; i++) {
            const before = daemonState().heartbeatAt;
            blocked = true;
            try {
                for (const close of links) close();
                await until('RPC offline', async () => {
                    const presence = await rpc(next, 'rpc-presence', { method: getRpcRoute(machineId, method) });
                    const state = daemonState();
                    return presence.available === false && state?.transportHealth === 'offline' && state.heartbeatAt > before;
                });
                if (i === 1) await sleep(4000);
            } finally {
                blocked = false;
            }
            await verifyDaemon(next);
            assert.equal(daemonState().pid, daemon.pid);
            assert.equal((await control(next, 'get', sid)).activeDeviceId, 'next');
        }
    });
    await check('duplicate daemon startup leaves the live owner in place', async () => {
        const duplicate = start(cliDir, 'src/index.ts', 'daemon', 'start-sync');
        await until('duplicate exit', () => !processes.has(duplicate), 10000);
        assert.equal(daemonState()?.pid, daemon.pid);
        await verifyDaemon(next);
    });
    await check('daemon crash, five concurrent replacements elect a single owner', async () => {
        await stop(daemon, 'SIGKILL');
        const candidates = Array.from({ length: 5 }, () => start(cliDir, 'src/index.ts', 'daemon', 'start-sync'));
        await until('sole daemon', () => {
            const running = candidates.filter(child => processes.has(child));
            assert(running.length > 0, 'all replacements exited');
            return running.length === 1 && running[0].pid === daemonState()?.pid;
        }, 25000);
        daemon = candidates.find(child => processes.has(child));
        for (const other of candidates) if (other !== daemon) assert.equal(await other.done, 0);
        await verifyDaemon(next);
        const owner = JSON.parse(readFileSync(join(home, 'daemon.state.json.lock'), 'utf8'));
        assert.equal(owner.processIdentity.pid, daemon.pid);
        assert(owner.ownerNonce === daemonState()?.ownerNonce);
    });
    await check('server restart with live daemon', async () => {
        await stopServers();
        await boot();
        const replacement = await connect('next');
        const peers = await Promise.all(Array.from({ length: 7 }, (_, i) => connect('rpc-' + i, undefined, i % 2 ? replicaUrl : url)));
        await Promise.all([replacement, ...peers].map(verifyDaemon));
        assert.equal(daemonState().pid, daemon.pid);
    });
    if (cluster) await check('owner replica crash while observer stays connected', async () => {
        const id = (await create('abrupt')).session.id;
        const observer = await connect('observer');
        const holder = await connect('holder', undefined, replicaUrl);
        assert.equal((await control(holder, 'claim', id)).result, 'granted');
        assert.equal((await control(observer, 'claim', id)).result, 'occupied');
        await stop(replica, 'SIGKILL');
        await until('replica control release', async () => {
            const response = await control(observer, 'claim', id);
            if (response.result === 'granted') return true;
            await sleep(850);
            return false;
        }, 35000);
    });
}
try {
    await exercise();
    if (failures.length) process.exitCode = 1;
} finally { await cleanup(); }
