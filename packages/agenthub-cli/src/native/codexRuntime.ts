import { join } from 'node:path';
import { configuration } from '../configuration';
import { RpcRejected } from '../api/rpc/RpcRejected';
import { QueueJournal } from './queueJournal';
import { randomUUID } from 'node:crypto';
import type { NativeAction, NativeRuntime, NativeTask } from '@artsum/agenthub-wire';
import { z } from 'zod';
import type { ApiSessionClient } from '../api/apiSession';
import { reduceTask, Runtime } from './runtime';

export type Launch = Extract<NativeAction, { type: 'queue-start' | 'review' }>;
export type NativeRead = (method: string, params: Record<string, unknown>) => Promise<unknown>;
const id = z.string().min(1).max(512);
const queueItem = z.object({
    id,
    clientUserMessageId: id,
    input: z.array(z.object({ type: z.string(), text: z.string().optional() })),
});
const terminal = z.object({ processId: id, itemId: id, command: z.string() });
const server = z.object({ name: id, runtimeStatus: id.nullish(), authStatus: id.nullish() });
const goal = z
    .object({
        status: id,
        tokensUsed: z.number(),
        tokenBudget: z.number().nullable(),
        updatedAt: z.number().optional(),
    })
    .passthrough();
const basic: NativeAction['type'][] = ['refresh', 'configure', 'review'];
const queueOps: NativeAction['type'][] = ['queue-add', 'queue-start', 'queue-order', 'queue-remove', 'queue-edit'];

async function list<T>(
    rpc: NativeRead,
    method: string,
    params: Record<string, unknown>,
    row: z.ZodType<T>,
    max: number,
) {
    const data: T[] = [];
    const seen = new Set<string>();
    let cursor: string | undefined;
    do {
        const page = z
            .object({ data: z.array(row), nextCursor: z.string().nullish() })
            .parse(await rpc(method, { ...params, cursor, limit: 50 }));
        data.push(...(page.data as T[]));
        cursor = page.nextCursor ?? undefined;
        if (data.length > max || seen.size > 32 || (cursor && seen.has(cursor)))
            throw new Error('Native list incomplete');
        if (cursor) seen.add(cursor);
    } while (cursor);
    return data;
}

export class CodexRuntime extends Runtime {
    private rpc?: NativeRead;
    private threadId?: string;
    private refreshId = 0;
    private goalRevision = 0;
    private goalEvents = 0;
    private timer?: NodeJS.Timeout;
    private journal = new QueueJournal();
    private changes = new Set<'queue' | 'skills' | 'terminals'>();
    private refreshing = 0;
    private delivered = new Set<string>();
    private retiredAssignments = new Set<string>();

    constructor(
        session: () => ApiSessionClient,
        private launch: (action: Launch, generation: string, reauthorize?: () => Promise<boolean>) => void,
        private updateGoal: (message: Record<string, unknown>) => void,
    ) {
        super('codex', session);
    }

    async open(threadId: string, request: NativeRead) {
        if (this.threadId !== threadId) {
            const sid = this.session().sessionId;
            this.journal = sid
                ? new QueueJournal(JSON.stringify([sid, threadId]), join(configuration.agentHubHomeDir, 'native-queue'))
                : new QueueJournal();
            this.delivered.clear();
            this.retiredAssignments.clear();
        }
        clearTimeout(this.timer);
        this.changes.clear();
        this.threadId = threadId;
        this.rpc = request;
        this.goalRevision = 0;
        this.patch({
            generation: randomUUID(),
            model: undefined,
            requestedModel: undefined,
            tasks: [],
            queue: undefined,
            terminals: undefined,
            goal: undefined,
            steps: undefined,
            notice: undefined,
            draft: undefined,
            phase: 'idle',
            delivery: undefined,
            report: undefined,
        });
        this.bind(basic, (a, check) => this.action(a, check));
        await this.refresh();
    }

    reset() {
        this.rpc = undefined;
        clearTimeout(this.timer);
        this.refreshId++;
        this.patch(
            {
                generation: randomUUID(),
                phase: 'offline',
                capabilities: [],
                tasks: [],
                queue: undefined,
                terminals: undefined,
                draft: undefined,
            },
            true,
        );
    }

    override close() {
        this.rpc = undefined;
        this.refreshId++;
        clearTimeout(this.timer);
        super.close();
    }

    private rates(value: unknown) {
        const window = z.object({
            usedPercent: z.number().min(0).max(100),
            resetsAt: z.number().nullish(),
            windowDurationMins: z.number().nullish(),
        });
        const limits = z.object({ primary: window.nullish(), secondary: window.nullish() }).safeParse(value);
        if (!limits.success) return;
        const windows = Object.entries(limits.data).flatMap(([id, w]) =>
            w
                ? [
                      {
                          id,
                          label: w.windowDurationMins ? w.windowDurationMins + ' min' : id,
                          utilization: w.usedPercent,
                          resetsAt: w.resetsAt == null ? null : w.resetsAt * 1000,
                      },
                  ]
                : [],
        );
        const capturedAt = Date.now();
        this.session().updateAgentState((s) => ({ ...s, usageLimits: { windows, capturedAt } }));
    }

    private applyGoal(value: unknown) {
        const parsed = goal.nullable().safeParse(value);
        if (!parsed.success) return;
        const g = parsed.data;
        if (
            (g?.threadId && g.threadId !== this.threadId) ||
            (g?.updatedAt &&
                (g.updatedAt < this.goalRevision ||
                    (!this.state.goal && !!this.goalRevision && g.updatedAt === this.goalRevision)))
        )
            return;
        this.goalRevision = g?.updatedAt ?? this.goalRevision;
        this.goalEvents++;
        this.patch({ goal: g ? { status: g.status, used: g.tokensUsed, budget: g.tokenBudget } : undefined });
        this.updateGoal({ threadId: this.threadId, type: g ? 'thread_goal_updated' : 'thread_goal_cleared', goal: g });
    }

    private async readQueue(rpc: NativeRead, threadId: string) {
        const rows = await list(rpc, 'thread/queue/list', { threadId }, queueItem, 200);
        const queue = rows.map((q) => ({
            id: q.id,
            messageId: q.clientUserMessageId,
            editable:
                q.input.length === 1 && q.input[0].type === 'text' && (q.input[0].text?.length ?? Infinity) <= 32000,
            text: q.input
                .map((i) => i.text ?? '[' + i.type + ']')
                .join(' ')
                .slice(0, 32000),
        }));
        if (queue.reduce((n, q) => n + q.text.length, 0) > 64000) throw new Error('Queue is too large');
        if (new Set(queue.map((q) => q.id)).size !== queue.length) throw new Error('Duplicate queue entry');
        return queue;
    }

    async refresh(force = false) {
        const rpc = this.rpc,
            threadId = this.threadId;
        if (!rpc || !threadId) return;
        const ref = ++this.refreshId;
        this.refreshing = ref;
        const revision = this.goalEvents;
        const valid = () => ref === this.refreshId;
        const capabilities = [...basic];
        const apply = (ops: NativeAction['type'][], data: Partial<NativeRuntime>) => {
            if (!valid()) return;
            capabilities.push(...ops);
            this.patch({ ...data, capabilities: [...capabilities] });
        };
        // Each read independently gates its controls. A missing experimental
        // method must not block status updates or the conversation.
        await Promise.allSettled([
            process.env.AGENTHUB_NATIVE_QUEUE !== '0' &&
                this.readQueue(rpc, threadId).then((queue) => {
                    if (valid()) this.journal.observe(queue);
                    apply(queueOps, { queue });
                }),
            process.env.AGENTHUB_NATIVE_TERMINALS !== '0' &&
                list(rpc, 'thread/backgroundTerminals/list', { threadId }, terminal, 100).then((rows) =>
                    apply(['stop-terminal'], {
                        terminals: rows.map((t) => ({
                            id: t.processId,
                            itemId: t.itemId,
                            command: t.command.slice(0, 1024),
                        })),
                    }),
                ),
            rpc('thread/goal/get', { threadId }).then((result) => {
                const current = z.object({ goal: goal.nullable() }).parse(result);
                if (valid() && revision === this.goalEvents) this.applyGoal(current.goal);
                apply(['goal'], {});
            }),
            rpc('skills/list', { cwds: [process.cwd()], forceReload: force }).then((result) => {
                const data = z
                    .object({
                        data: z.array(z.object({ skills: z.array(z.object({ name: id, enabled: z.boolean() })) })),
                    })
                    .parse(result);
                if (!valid()) return;
                const skills = [
                    ...new Set(data.data.flatMap((group) => group.skills.filter((s) => s.enabled).map((s) => s.name))),
                ];
                this.session().updateMetadata((m) => ({ ...m, skills, slashCommands: skills }));
                apply(['reload-skills'], {});
            }),
            list(rpc, 'mcpServerStatus/list', {}, server, 200).then((rows) => {
                if (valid())
                    this.session().updateMetadata((m) => ({
                        ...m,
                        mcpServers: rows.map((s) => ({
                            name: s.name,
                            status: s.runtimeStatus ?? s.authStatus ?? 'unknown',
                        })),
                    }));
            }),
            rpc('account/rateLimits/read', {}).then((result) => {
                if (valid()) this.rates((result as { rateLimits: unknown }).rateLimits);
            }),
        ]);
        if (valid()) this.refreshing = 0;
        if (valid())
            this.patch(
                {
                    capabilities,
                    ...(!capabilities.includes('queue-add') ? { queue: undefined } : {}),
                    ...(!capabilities.includes('stop-terminal') ? { terminals: undefined } : {}),
                },
                true,
            );
    }

    async action(a: NativeAction, reauthorize?: () => Promise<boolean>) {
        const rpc = this.rpc,
            threadId = this.threadId;
        if (!rpc || !threadId) throw new Error('Codex offline');
        const state = this.state;
        const queue = state.queue ?? [];
        const entry = 'id' in a ? queue.find((q) => q.id === a.id) : undefined;
        const input = (text: string) => [{ type: 'text', text, text_elements: [] }];
        switch (a.type) {
            case 'refresh':
            case 'reload-skills':
                return this.refresh(a.type === 'reload-skills');
            case 'configure':
                if (state.phase !== 'idle') throw new Error('Wait for the current turn');
                if (Object.keys(a.config).some((k) => k !== 'report')) throw new Error('Unsupported Codex setting');
                this.patch({ config: a.config }, true);
                return;
            case 'review':
            case 'queue-start':
                if (state.phase !== 'idle' || (a.type === 'queue-start' && !entry))
                    throw new Error('Codex is busy or entry expired');
                this.launch(a, state.generation, reauthorize);
                this.patch({ notice: '已进入本机待执行队列，启动前将再次核对控制权。' }, true);
                return;
            case 'goal': {
                if (!state.goal) throw new Error('No active goal');
                const revision = this.goalEvents;
                const result = await rpc('thread/goal/set', {
                    threadId,
                    status: a.status,
                    tokenBudget: a.tokenBudget,
                    origin: 'user',
                });
                if (rpc === this.rpc && state.generation === this.state.generation && revision === this.goalEvents)
                    this.applyGoal((result as { goal: unknown }).goal);
                return;
            }
            case 'stop-terminal':
                if (!state.terminals?.some((t) => t.id === a.id && t.itemId === a.itemId))
                    throw new Error('Terminal expired');
                const terminals = await list(rpc, 'thread/backgroundTerminals/list', { threadId }, terminal, 100);
                if (
                    (reauthorize && !(await reauthorize())) ||
                    rpc !== this.rpc ||
                    state.generation !== this.state.generation ||
                    !terminals.some((t) => t.processId === a.id && t.itemId === a.itemId)
                )
                    throw new RpcRejected('Terminal changed');
                await rpc('thread/backgroundTerminals/terminate', { threadId, processId: a.id });
                break;
            case 'queue-add': {
                const journal = this.journal;
                const existing = queue.find((q) => q.messageId === a.messageId);
                if (existing && (!existing.editable || existing.text !== a.text))
                    throw new RpcRejected('Queue intent conflict');
                if (!journal.begin(a.messageId, a.text)) return;
                try {
                    if (!existing)
                        await rpc('thread/queue/add', {
                            threadId,
                            clientUserMessageId: a.messageId,
                            input: input(a.text),
                        });
                } catch (error) {
                    if (error instanceof Error && /\(code=-(32600|32601|32602)\)$/.test(error.message)) {
                        journal.settle(a.messageId, 'rejected');
                        throw new RpcRejected('Queue request rejected');
                    }
                    throw error;
                }
                journal.settle(a.messageId, 'accepted');
                break;
            }
            case 'queue-edit':
            case 'queue-remove':
                if (!entry || (!entry.editable && a.type === 'queue-edit')) throw new Error('Queue entry unavailable');
                if (a.type === 'queue-edit')
                    await rpc('thread/queue/update', { threadId, queuedSubmissionId: a.id, input: input(a.text) });
                else await rpc('thread/queue/delete', { threadId, queuedSubmissionId: a.id });
                break;
            case 'queue-order':
                if (
                    a.ids.length !== queue.length ||
                    new Set(a.ids).size !== queue.length ||
                    !queue.every((q) => a.ids.includes(q.id))
                )
                    throw new Error('Queue changed');
                await rpc('thread/queue/reorder', { threadId, queuedSubmissionIds: a.ids });
                break;
            default:
                throw new Error('Unsupported operation');
        }
        if (rpc === this.rpc) this.scheduleRefresh(a.type === 'stop-terminal' ? 'terminals' : 'queue');
    }

    takeQueuedMessage(id: unknown) {
        if (typeof id !== 'string' || this.delivered.has(id)) return false;
        const result = this.journal.consume(id);
        if (!(result ?? this.state.queue?.some((q) => q.messageId === id))) return false;
        this.delivered.add(id);
        if (this.delivered.size > 1024) {
            const first = this.delivered.values().next().value!;
            this.delivered.delete(first);
        }
        return true;
    }

    private scheduleRefresh(kind: 'queue' | 'terminals' | 'skills') {
        if (kind === 'queue' && process.env.AGENTHUB_NATIVE_QUEUE === '0') return;
        this.changes.add(kind);
        clearTimeout(this.timer);
        this.timer = setTimeout(() => {
            const rpc = this.rpc;
            if (!rpc) return;
            if (this.refreshing) {
                this.scheduleRefresh(kind);
                return;
            }
            const changes = this.changes;
            this.changes = new Set();
            if (changes.size !== 1 || !changes.has('queue')) {
                void this.refresh();
                return;
            }
            // Queue edits can be frequent. Do not re-read account limits, MCP,
            // goals and skills for each native queue notification.
            const ref = ++this.refreshId;
            this.refreshing = ref;
            void this.readQueue(rpc, this.threadId!)
                .then((queue) => {
                    if (ref !== this.refreshId) return;
                    this.journal.observe(queue);
                    this.patch({ queue, capabilities: [...new Set([...this.state.capabilities, ...queueOps])] });
                })
                .catch(() => {
                    if (ref === this.refreshId)
                        this.patch({
                            queue: undefined,
                            capabilities: this.state.capabilities.filter((c) => !c.startsWith('queue-')),
                        });
                })
                .finally(() => {
                    if (this.refreshing === ref) this.refreshing = 0;
                });
        }, 300);
        this.timer.unref();
    }

    event(method: string, p: Record<string, any>) {
        if (!this.rpc || (p.threadId && p.threadId !== this.threadId)) return;
        switch (method) {
            case 'thread/queue/changed':
                this.scheduleRefresh('queue');
                break;
            case 'skills/changed':
                this.scheduleRefresh('skills');
                break;
            case 'account/rateLimits/updated':
                this.rates(p.rateLimits);
                break;
            case 'thread/goal/updated':
                this.applyGoal(p.goal);
                break;
            case 'thread/goal/cleared':
                this.applyGoal(null);
                break;
            case 'model/rerouted':
                if (typeof p.toModel === 'string') {
                    this.patch({ model: p.toModel, requestedModel: p.fromModel });
                    this.session().updateMetadata((m) => ({ ...m, currentModelCode: p.toModel }));
                }
                break;
            case 'thread/status/changed': {
                const flags = p.status?.activeFlags;
                if (p.status?.type === 'active')
                    this.patch({
                        phase: flags?.includes('waitingOnApproval')
                            ? 'approval'
                            : flags?.includes('waitingOnUserInput')
                              ? 'input'
                              : 'running',
                    });
                break;
            }
            case 'turn/plan/updated':
                if (Array.isArray(p.plan))
                    this.patch({
                        steps: p.plan
                            .slice(0, 100)
                            .map((s) => ({ text: String(s?.step ?? '').slice(0, 1024), status: s?.status })),
                    });
                break;
            case 'item/agentMessage/delta':
                if (typeof p.delta === 'string') this.delta(p.delta, p.itemId);
                break;
            case 'item/mcpToolCall/progress':
                if (typeof p.message === 'string') this.patch({ draft: p.message.slice(-4096) });
                break;
            case 'item/started':
            case 'item/completed': {
                const item = p.item;
                if (!item) break;
                if (
                    item.type === 'userMessage' &&
                    typeof item.clientId === 'string' &&
                    item.clientId === this.state.delivery?.id
                )
                    this.patch({ delivery: { id: item.clientId, status: 'received' } });
                if (item.type === 'commandExecution' && this.state.capabilities.includes('stop-terminal'))
                    this.scheduleRefresh('terminals');
                if (item.type === 'agentMessage' && method === 'item/completed') {
                    this.clearDraft(item.id);
                    if (this.state.config?.report && (!item.phase || item.phase === 'final_answer')) {
                        try {
                            this.finishReport(JSON.parse(item.text));
                        } catch {
                            this.finishReport(null);
                        }
                    }
                }
                if (item.type === 'collabAgentToolCall' || item.type === 'subAgentActivity') {
                    const ids = item.agentThreadId ? [item.agentThreadId] : item.receiverThreadIds;
                    if (!Array.isArray(ids)) break;
                    let tasks = this.state.tasks;
                    let truncated = false;
                    const assignment =
                        item.type === 'collabAgentToolCall' &&
                        typeof item.id === 'string' &&
                        ['spawnAgent', 'sendInput', 'resumeAgent'].includes(item.tool)
                            ? item.id
                            : undefined;
                    for (const receiver of ids) {
                        if (typeof receiver !== 'string' || !receiver || receiver.length > 512) continue;
                        const previous = tasks.find((t) => t.id === receiver);
                        if (assignment && assignment !== previous?.runId) {
                            if (this.retiredAssignments.has(JSON.stringify([receiver, assignment]))) continue;
                            if (previous?.runId) {
                                if (method !== 'item/started') continue;
                                this.retiredAssignments.add(JSON.stringify([receiver, previous.runId]));
                                if (this.retiredAssignments.size > 512) {
                                    this.retiredAssignments.delete(this.retiredAssignments.values().next().value!);
                                }
                            }
                            tasks = tasks.filter((t) => t.id !== receiver);
                        }
                        if (tasks.length >= 128 && !previous) truncated = true;
                        const info = item.agentsStates?.[receiver];
                        const kind = info?.status ?? item.kind;
                        const status: NativeTask['status'] =
                            kind === 'completed'
                                ? 'completed'
                                : kind === 'errored'
                                  ? 'failed'
                                  : ['interrupted', 'shutdown', 'notFound'].includes(kind)
                                    ? 'stopped'
                                    : 'running';
                        tasks = reduceTask(tasks, {
                            id: receiver,
                            runId: assignment ?? previous?.runId,
                            role: item.agentPath ?? item.agentType,
                            title: String(item.agentPath ?? item.prompt ?? receiver).slice(0, 512),
                            detail: info?.message?.slice(0, 2048),
                            status,
                            parentId: item.senderThreadId ?? this.threadId,
                        });
                    }
                    this.patch({
                        tasks,
                        ...(truncated ? { notice: '子任务较多，当前仅显示 128 项，优先保留运行中的任务。' } : {}),
                    });
                }
                break;
            }
        }
    }
}
