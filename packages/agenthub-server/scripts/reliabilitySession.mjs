// Runs in the CLI package's tsx environment. Only accepts an IPC fixture from
// the isolated loopback harness. No provider, CLI globals or real prompts.
import assert from 'node:assert/strict';
import { ApiSessionClient } from '../../agenthub-cli/src/api/apiSession.ts';
import { Runtime } from '../../agenthub-cli/src/native/runtime.ts';
import { configuration } from '../../agenthub-cli/src/configuration.ts';

assert(process.send && process.env.NODE_ENV === 'test');
assert.match(configuration.serverUrl, /^http:\/\/127\.0\.0\.1:\d+$/);
process.once('message', async ({ sessionId, seq, token, secret, runnerEpoch, testStaleWrite, metadataVersion = 0, simulateNative }) => {
    const client = new ApiSessionClient(token, {
        id: sessionId, seq, runnerEpoch, encryptionKey: Buffer.from(secret, 'base64'), encryptionVariant: 'legacy',
        metadata: { path: process.env.HOME }, metadataVersion, agentState: null, agentStateVersion: 0,
    });
    client.on('archived', () => process.send({rejected:true}));
    if (testStaleWrite) {
        client.suppressNextArchiveSignal();
        client.skipExistingMessages();
    } else {
        await client.activateRunner();
    }
    const runtime = simulateNative ? new Runtime('codex', () => client) : undefined;
    if (runtime) {
        runtime.bind(['refresh'], async () => {});
        process.send({ ready: true });
    }
    client.onUserMessage(message => {
        const n = Number(message.content.text);
        assert(Number.isSafeInteger(n));
        if (!runtime && !testStaleWrite) assert.equal(message.localKey, 'mobile-' + n);
        if (runtime) {
            runtime.patch({phase:'running'}, true);
            for (let index = 0; index < 100; index++) runtime.delta(String(index), String(n));
            runtime.patch({phase:'idle',draft:undefined,delivery:{id:String(n),status:'received'}}, true);
        }
        process.send({ n });
    });
    if (testStaleWrite) client.updateMetadata(metadata => ({ ...metadata, lifecycleState: 'running' }));
    process.once('message', async () => {
        runtime?.close();
        await client.flush();
        await client.sendSessionDeath();
        await client.close();
        process.exit(0);
    });
});
