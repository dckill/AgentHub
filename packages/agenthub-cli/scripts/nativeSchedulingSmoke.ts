/** Run against explicitly selected local binaries. Uses only generated history,
 * an empty HOME and a loopback-only Responses fixture. No real model or daemon. */
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';

async function main() {
    const tools = process.argv[2];
    const sdk = process.argv[3];
    assert(tools && isAbsolute(tools), 'Pass an absolute directory containing codex and claude');
    const root = await mkdtemp(join(tmpdir(), 'agenthub-native-'));
    const cwd = join(root, 'repo');
    const prompts: string[][] = [];
    const server = createServer(async (req, res) => {
        if (req.method !== 'POST' || req.url !== '/v1/responses') {
            res.writeHead(404);
            res.end();
            return;
        }
        let input = '';
        for await (const bytes of req) input += bytes;
        const payload = JSON.parse(input);
        const texts = payload.input.flatMap((item: { role: string; content: { text?: string }[] }) =>
            item.role === 'user' ? item.content.map((part) => part.text) : [],
        );
        prompts.push(texts.filter((text: string) => ['first', 'second', 'after'].includes(text)));
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        const events = [
            { type: 'response.created', response: { id: 'r' } },
            {
                type: 'response.output_item.done',
                item: {
                    type: 'message',
                    id: randomUUID(),
                    role: 'assistant',
                    content: [{ type: 'output_text', text: 'ok' }],
                    phase: 'final_answer',
                },
            },
            {
                type: 'response.completed',
                response: { id: 'r', usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } },
            },
        ];
        for (const event of events) res.write('event: ' + event.type + '\ndata: ' + JSON.stringify(event) + '\n\n');
        res.end();
    });
    const path = tools + ':' + dirname(process.execPath) + ':/usr/bin:/bin';
    try {
        await mkdir(cwd);
        process.env = {
            PATH: path,
            HOME: root,
            CODEX_HOME: root,
            CLAUDE_CONFIG_DIR: root,
            AGENTHUB_HOME_DIR: join(root, 'agenthub'),
            DISABLE_AUTOUPDATER: '1',
            CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
        };
        for (const binary of ['codex', 'claude'])
            console.log(
                execFileSync(join(tools, binary), ['--version'], {
                    cwd,
                    encoding: 'utf8',
                    timeout: 10_000,
                    killSignal: 'SIGKILL',
                }).trim(),
            );
        server.listen(0, '127.0.0.1');
        await once(server, 'listening');
        const address = server.address();
        assert(address && typeof address === 'object');
        await writeFile(
            join(root, 'config.toml'),
            [
                'model_provider="localfixture"',
                'model="gpt-5"',
                '[model_providers.localfixture]',
                'name="test"',
                'base_url="http://127.0.0.1:' + address.port + '/v1"',
                'wire_api="responses"',
                'request_max_retries=0',
                'stream_max_retries=0',
            ].join('\n'),
        );
        const { CodexAppServerClient } = await import('../src/codex/codexAppServerClient');
        const { forkCodexThread, listCodexRewindPoints } = await import('../src/codex/codexThreadFork');
        const opts = { cwd, approvalPolicy: 'never', sandbox: 'read-only' } as const;
        const client = new CodexAppServerClient(undefined, { cwd });
        let ids: string[] = [];
        try {
            await client.connect();
            const { threadId } = await client.startThread(opts);
            for (const prompt of ['first', 'second']) {
                const result = await client.sendTurnAndWait(prompt, {
                    clientUserMessageId: 'client-' + prompt,
                    turnTimeoutMs: 10000,
                });
                assert.equal(result.aborted, false);
            }
            const source = (await client.readThread({ threadId })).thread;
            const points = listCodexRewindPoints(source);
            assert.deepEqual(
                points.map((p) => p.text),
                ['first', 'second'],
            );
            for (const point of points) {
                const copy = await forkCodexThread(client, { ...opts, threadId, cutAfterItemId: point.itemId });
                ids.push(copy.newCodexThreadId);
            }
            assert.deepEqual(listCodexRewindPoints((await client.readThread({ threadId })).thread), points);
        } finally {
            await client.disconnect();
        }
        for (const [index, threadId] of ids.entries()) {
            const reader = new CodexAppServerClient(undefined, { cwd });
            try {
                await reader.connect();
                await reader.resumeThread({ ...opts, threadId });
                await reader.sendTurnAndWait('after', { turnTimeoutMs: 10000 });
                assert.deepEqual(prompts.at(-1), index === 0 ? ['first', 'after'] : ['first', 'second', 'after']);
            } finally {
                await reader.disconnect();
            }
        }
        console.log('Codex fork, source preservation and restart passed');
        const { CodexRuntime } = await import('../src/native/codexRuntime');
        const { setTimeout: delay } = await import('node:timers/promises');
        const probe = new CodexAppServerClient(undefined, { cwd });
        const stub = {
            rpcHandlerManager: { registerHandler() {}, unregisterHandler() {} },
            updateMetadata() {},
            updateAgentState() {},
        };
        const runtime = (probe.runtime = new CodexRuntime(
            () => stub as never,
            () => {},
            () => {},
        ));
        const seen: string[] = [];
        probe.setEventHandler((event) => seen.push(event.type));
        try {
            await probe.connect();
            const { threadId } = await probe.startThread(opts);
            await probe.sendTurnAndWait('setup', { turnTimeoutMs: 10000 });
            await runtime.refresh();
            assert(runtime.state.capabilities.includes('goal'));
            await probe.setGoal({ threadId, objective: 'sample', status: 'paused', tokenBudget: 1000 });
            await runtime.refresh();
            assert.equal(runtime.state.goal?.budget, 1000);
            await probe.clearGoal({ threadId });
            if (runtime.state.capabilities.includes('queue-add')) {
                const add = { type: 'queue-add', text: 'queued', messageId: randomUUID() } as const;
                await runtime.action(add);
                await runtime.action(add);
                for (let i = 0; i < 100 && (!seen.includes('queued_user_message') || probe.turnId); i++)
                    await delay(30);
                assert.equal(seen.filter((v) => v === 'queued_user_message').length, 1);
                assert.equal(probe.turnId, null);
                console.log('Codex automatic queue consumption passed');
            }
            const review = await probe.launchAndWait(
                { type: 'review', target: { type: 'custom', instructions: 'Review sample text only.' } },
                runtime.state.generation,
            );
            assert.equal(review.aborted, false);
            console.log('Codex goals and inline review passed');
        } finally {
            runtime.close();
            await probe.disconnect();
        }
        const { query } = await import('../src/claude/sdk/query');
        let done!: () => void;
        const wait = new Promise<void>((resolve) => (done = resolve));
        const q = query({
            prompt: (async function* () {
                await wait;
            })(),
            options: { cwd, settingSources: [], strictMcpConfig: true, tools: [] },
        });
        try {
            const init = await q.initialize();
            assert(Array.isArray(init.commands) && Array.isArray(init.models) && Array.isArray(init.agents));
            const context = await q.getContextUsage();
            assert.equal(typeof context.maxTokens, 'number');
            assert(Array.isArray((await q.mcpServerStatus()).mcpServers));
            assert(Array.isArray((await q.interrupt()).still_queued));
        } finally {
            done();
            for await (const _message of q) {
                /* drain the process */
            }
        }
        console.log('Claude catalog, context, MCP and interrupt passed');
        if (!sdk) return;
        assert(isAbsolute(sdk));
        const sdkUrl = pathToFileURL(join(sdk, 'node_modules', '@anthropic-ai', 'claude-agent-sdk', 'sdk.mjs')).href;
        const api = await import(sdkUrl);
        const { getProjectPath } = await import('../src/claude/utils/path');
        const dir = getProjectPath(cwd);
        const id = randomUUID();
        const file = join(dir, id + '.jsonl');
        await mkdir(dir, { recursive: true });
        const rows = ['first', 'answer', 'second'].map((content, i) => {
            const role = i === 1 ? 'assistant' : 'user';
            return {
                type: role,
                uuid: randomUUID(),
                sessionId: id,
                cwd,
                timestamp: new Date().toISOString(),
                message: { role, content },
                isSidechain: false,
                parentUuid: null as string | null,
            };
        });
        for (let i = 1; i < rows.length; i++) rows[i].parentUuid = rows[i - 1].uuid;
        const lines = rows.map((row) => JSON.stringify(row)).join('\n') + '\n';
        await writeFile(file, lines);
        const { listClaudeRewindPoints } = await import('../src/claude/utils/claudeSessionFork');
        const { inspectClaudeHistory } = await import('../src/native/catalog');
        const points = await listClaudeRewindPoints(dir, id);
        assert.equal((await inspectClaudeHistory(api, id, cwd, points)).matched, 2);
        assert((await api.listSessions({ dir: cwd })).some((row: { sessionId: string }) => row.sessionId === id));
        const fork = await api.forkSession(id, { dir: cwd, upToMessageId: rows[1].uuid });
        const copy = await api.getSessionMessages(fork.sessionId, { dir: cwd });
        assert.deepEqual(
            copy.map((m: { message: { content: string } }) => m.message.content),
            ['first', 'answer'],
        );
        assert.notEqual(copy[0].uuid, rows[0].uuid);
        assert.equal(await readFile(file, 'utf8'), lines);
        console.log('Official Claude SDK listing, messages, UUID remapping and turn cut passed');
    } finally {
        server.closeAllConnections();
        server.close();
        await rm(root, { recursive: true, force: true });
    }
}
main().catch((e) => {
    console.error(e);
    process.exitCode = 1;
});
