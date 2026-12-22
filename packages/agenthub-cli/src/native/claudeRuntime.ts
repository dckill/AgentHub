import { RpcRejected } from '../api/rpc/RpcRejected';
import { createHash } from 'node:crypto';
import { reviewAvailable, runReview, previewReview } from './delegation';
import type { NativeAction, NativeConfig, NativeTask } from '@artsum/agenthub-wire';
import type { Query, SDKMessage } from '../claude/sdk';
import type { ApiSessionClient } from '../api/apiSession';
import { active, reduceTask, Runtime } from './runtime';
import { z } from 'zod';

const name = z.string().trim().min(1).max(512);
const names = z.array(z.object({ name })).catch([]);
const catalog = z.object({
    agents: names,
    commands: names,
    models: z
        .array(
            z.object({
                value: name,
                displayName: name.optional(),
                description: z.string().optional(),
                supportedEffortLevels: z.array(name).optional(),
            }),
        )
        .catch([]),
});
const taskEvent = z.object({
    task_id: name,
    subagent_type: name.optional(),
    task_type: name.optional(),
    run_id: name.optional(),
    tool_use_id: name.optional(),
    parent_task_id: name.optional(),
    description: z.string().optional(),
    summary: z.string().optional(),
    status: z.string().optional(),
    ambient: z.boolean().optional(),
    is_backgrounded: z.boolean().optional(),
});

function mergeTask(tasks: NativeTask[], raw: unknown, background = false) {
    const parsed = taskEvent.safeParse(raw);
    if (!parsed.success) return tasks;
    const t = parsed.data;
    const old = tasks.find((row) => row.id === t.task_id && row.runId === t.run_id);
    const status =
        t.status === 'completed' || t.status === 'failed'
            ? t.status
            : t.status === 'stopped' || t.status === 'killed'
              ? 'stopped'
              : background || (t.is_backgrounded ?? old?.status === 'background')
                ? 'background'
                : 'running';
    return reduceTask(tasks, {
        ...old,
        id: t.task_id,
        runId: t.run_id,
        toolUseId: t.tool_use_id ?? old?.toolUseId,
        parentId: t.parent_task_id ?? old?.parentId,
        ambient: t.ambient ?? old?.ambient,
        role: t.subagent_type ?? old?.role ?? t.task_type,
        status,
        title: (t.description ?? old?.title ?? t.task_id).slice(0, 512),
        detail: t.summary?.slice(0, 2048) ?? old?.detail,
    });
}

export class ClaudeRuntime extends Runtime {
    query?: Query;
    private models = new Set<string>();
    private lastInput?: { uuid: string; id: string };
    private stopped?: string;
    private review?: AbortController;
    private readonly reviewed = new Map<string, string>();
    config: NativeConfig = {};
    constructor(
        session: () => ApiSessionClient,
        private pending?: { ids: () => string[]; discard: (ids: Set<string>) => number },
    ) {
        super('claude', session);
        const prior = session().getPreviousReview?.();
        if (prior) {
            this.reviewed.set(prior.taskId, 'previous-generation');
            this.patch({ delegation: prior });
        }
    }

    queued() {
        const pendingIds = this.pending?.ids().slice(0, 100);
        this.patch({ pendingIds });
    }

    private retiredRuns = new Set<string>();
    private acceptTask(tasks: NativeTask[], raw: unknown, authoritative: boolean, background = false) {
        const event = taskEvent.safeParse(raw);
        if (!event.success) return tasks;
        const { task_id: id, run_id: run } = event.data;
        const key = (value?: string) => JSON.stringify([id, value]);
        if (this.retiredRuns.has(key(run))) return tasks;
        const previous = tasks.find((t) => t.id === id);
        if (previous && previous.runId !== run) {
            if (!authoritative || !run) return tasks;
            this.retiredRuns.add(key(previous.runId));
            if (this.retiredRuns.size > 512) this.retiredRuns.delete(this.retiredRuns.values().next().value!);
            tasks = tasks.filter((t) => t !== previous);
        }
        return mergeTask(tasks, raw, background);
    }

    private awaiting = new Map<string, 'approval' | 'input'>();
    interaction(id: string, kind?: 'approval' | 'input') {
        if (kind) this.awaiting.set(id, kind);
        else this.awaiting.delete(id);
        const current = this.awaiting.values().next().value;
        if (current) this.patch({ phase: current }, true);
        else if (this.state.phase === 'approval' || this.state.phase === 'input') this.patch({ phase: 'running' });
    }

    async start(query: Query) {
        this.query = query;
        const init = await query.initialize().catch(() => null);
        if (this.query !== query) return;
        const parsed = catalog.safeParse(init);
        const data = parsed.success ? parsed.data : null;
        this.models = new Set(data?.models.map((m) => m.value));
        if (data) {
            this.session().updateMetadata((meta) => ({
                ...meta,
                ...(data.models.length
                    ? {
                          models: data.models.map((m) => ({
                              code: m.value,
                              value: m.displayName ?? m.value,
                              description: m.description,
                              supportedReasoningEfforts: m.supportedEffortLevels?.map((code) => ({
                                  code,
                                  value: code,
                              })),
                          })),
                      }
                    : {}),
                ...(data.commands.length ? { slashCommands: data.commands.map((c) => c.name) } : {}),
            }));
        }
        this.patch({ agents: data?.agents.slice(0, 128).map((a) => a.name), config: this.config });
        const capabilities: NativeAction['type'][] = this.pending ? ['clear-pending'] : [];
        this.queued();
        const binary =
            typeof init?.claude_code_version === 'string'
                ? { version: init.claude_code_version }
                : await query.binaryVersion?.().catch(() => null);
        if (this.query !== query) return;
        const version = /^2\.1\.(\d+)/.exec(String(binary?.version));
        if (data) {
            capabilities.push('refresh', 'context');
            if (version && Number(version[1]) >= 206) {
                capabilities.push('configure', 'stop-task', 'reload-plugins');
                capabilities.push('background', 'reload-skills');
            }
        }
        this.bind(capabilities, (a) => this.action(a));
        if (
            data &&
            process.env.AGENTHUB_NATIVE_REVIEW !== '0' &&
            this.session().getMetadata?.()?.machineId &&
            (await reviewAvailable()) &&
            this.query === query
        ) {
            this.patch({ capabilities: [...this.state.capabilities, 'preview-review', 'delegate', 'stop-review'] });
        }
    }

    private modelRequest = 0;
    async changeModel(model: string | undefined) {
        if (!this.query || (model && !this.models.has(model))) return false;
        try {
            this.patch({ requestedModel: model ?? 'default' });
            const query = this.query;
            const generation = this.state.generation;
            const request = ++this.modelRequest;
            await query.setModel(model ?? 'default');
            if (query !== this.query || this.state.generation !== generation || request !== this.modelRequest)
                return false;
            this.patch({ confirmedModel: model ?? 'default' });
            return true;
        } catch {
            return false;
        }
    }

    input(uuid: string, id?: string) {
        this.queued();
        this.lastInput = { uuid, id: id || uuid };
        this.stopped = undefined;
        this.patch({
            sourceTurnId: undefined,
            phase: 'running',
            retryAt: undefined,
            draft: undefined,
            report: undefined,
        });
    }

    async interrupt() {
        const q = this.query;
        const input = this.lastInput;
        if (!q || !input || this.state.phase === 'idle') return false;
        this.stopped = input.uuid;
        const result = await q.interrupt();
        if (this.query !== q || this.lastInput !== input) return true;
        const queued = result.still_queued?.includes(input.uuid);
        if (queued) this.stopped = undefined;
        this.patch(
            {
                delivery: {
                    id: input.id,
                    status: queued ? 'queued' : result.cancelled?.includes(input.uuid) ? 'cancelled' : 'received',
                },
            },
            true,
        );
        return true;
    }

    wasStopped() {
        return !!this.stopped && this.stopped === this.lastInput?.uuid;
    }

    override close() {
        this.review?.abort();
        const d = this.state.delegation;
        if (d?.status === 'running') this.patch({ delegation: { ...d, status: 'lost' } });
        super.close();
    }

    private async delegate(a: Extract<NativeAction, { type: 'delegate' | 'preview-review' }>) {
        const session = this.session();
        const meta = session.getMetadata();
        if (!meta?.machineId || !meta.path || this.state.phase !== 'idle' || a.sourceTurnId !== this.state.sourceTurnId)
            throw new RpcRejected('Review unavailable');
        if (a.type === 'preview-review') {
            const generation = this.state.generation;
            const preview = await previewReview({
                ...a,
                parentSessionId: session.sessionId,
                cwd: meta.path,
                signal: AbortSignal.timeout(15000),
            }).catch(() => {
                throw new RpcRejected('Review snapshot unavailable');
            });
            if (
                session !== this.session() ||
                generation !== this.state.generation ||
                a.sourceTurnId !== this.state.sourceTurnId
            )
                throw new RpcRejected('Review expired');
            return { preview };
        }
        const taskId = createHash('sha256')
            .update(JSON.stringify([session.sessionId, a.sourceTurnId]))
            .digest('hex');
        const signature = createHash('sha256')
            .update(JSON.stringify([a.baseCommit, a.summary, a.expectedDigest]))
            .digest('hex');
        const previous = this.reviewed.get(taskId);
        if (
            previous === signature &&
            this.state.delegation?.taskId === taskId &&
            ['running', 'completed'].includes(this.state.delegation.status)
        )
            return;
        if (previous || this.review) throw new RpcRejected('Review unavailable');
        this.reviewed.set(taskId, signature);
        const delegation = {
            taskId,
            sourceTurnId: a.sourceTurnId,
            baseCommit: a.baseCommit,
            summary: a.summary,
            parentSessionId: session.sessionId,
            machineId: meta.machineId,
            status: 'running' as const,
        };
        const controller = (this.review = new AbortController());
        this.patch({ delegation }, true);
        void runReview({ ...a, parentSessionId: session.sessionId, cwd: meta.path, signal: controller.signal })
            .then((result) => {
                if (controller.signal.aborted || this.state.delegation?.taskId !== taskId || this.session() !== session)
                    return;
                this.patch(
                    {
                        delegation: {
                            ...delegation,
                            baseCommit: result.baseCommit,
                            digest: result.digest,
                            status: result.report ? 'completed' : 'failed',
                            report: result.report,
                        },
                        ...(!result.report
                            ? { notice: '复核输出格式无效，未继续派发。' + (result.invalid ?? '').slice(0, 900) }
                            : {}),
                    },
                    true,
                );
                const body = result.report
                    ? [result.report.passed ? '通过' : '未通过', result.report.summary, ...result.report.findings].join(
                          '\n',
                      )
                    : result.invalid;
                session.sendSessionEvent({
                    type: 'message',
                    message: [
                        'Codex 只读复核 · ' + taskId,
                        '来源 ' + delegation.parentSessionId + ' · ' + a.sourceTurnId + ' · ' + delegation.machineId,
                        '基准 ' + result.baseCommit + ' · SHA-256 ' + result.digest,
                        a.summary,
                        body,
                    ].join('\n'),
                });
            })
            .catch(() => {
                if (this.state.delegation?.taskId === taskId)
                    this.patch(
                        {
                            delegation: { ...delegation, status: controller.signal.aborted ? 'stopped' : 'failed' },
                            notice: controller.signal.aborted
                                ? '复核已停止。'
                                : '复核失败，请检查基准、已跟踪变更大小和本机 Codex 登录。',
                        },
                        true,
                    );
            })
            .finally(() => {
                if (this.review === controller) this.review = undefined;
            });
        return;
    }

    async action(a: NativeAction) {
        const q = this.query;
        if (!q) throw new Error('Claude offline');
        if (a.type === 'clear-pending') {
            const snapshot = new Set(this.state.pendingIds);
            if (!this.pending || a.ids.some((id) => !snapshot.has(id))) throw new Error('Pending queue changed');
            const before = new Set(this.pending.ids());
            const removed = this.pending.discard(new Set(a.ids));
            const after = new Set(this.pending.ids());
            const removedIds = [...new Set(a.ids)].filter((id) => before.has(id) && !after.has(id));
            this.queued();
            this.patch({ notice: '已撤回 ' + removed + ' 条尚未交给 Claude 的消息。' }, true);
            for (const id of removedIds) this.session().recordInputDelivery?.({ id, status: 'cancelled' });
            return { removedIds };
        }
        if (a.type === 'preview-review' || a.type === 'delegate') return this.delegate(a);
        if (a.type === 'stop-review') {
            if (!this.review || this.state.delegation?.taskId !== a.id || this.state.delegation.status !== 'running')
                throw new Error('Review expired');
            this.review.abort();
            this.patch({ delegation: { ...this.state.delegation, status: 'stopped' } }, true);
            return;
        }
        if (a.type === 'stop-task' || a.type === 'background') {
            const t = this.state.tasks.find((t) => t.id === a.id && t.runId === a.runId && active(t));
            if (!t) throw new Error('Task is no longer running');
            if (a.type === 'stop-task') return q.stopTask(t.id);
            if (!t.toolUseId || t.status !== 'running') throw new Error('Task cannot be backgrounded');
            const result = await q.backgroundTask(t.toolUseId).catch((error) => {
                if (
                    q === this.query &&
                    /disabled|unknown (?:control request|subtype)|unsupported/i.test(String(error))
                ) {
                    this.patch(
                        {
                            capabilities: this.state.capabilities.filter((c) => c !== 'background'),
                            notice: '当前 Claude 会话未启用转后台。',
                        },
                        true,
                    );
                }
                throw error;
            });
            if (result?.backgrounded === false) throw new Error('Task is no longer in foreground');
            return;
        }
        if (a.type === 'configure') {
            if (this.state.phase !== 'idle') throw new Error('Wait for Claude to finish first');
            if (a.config.agent && !this.state.agents?.includes(a.config.agent)) throw new Error('Unknown agent');
            this.config = a.config;
            this.patch({ config: a.config, notice: '设置将在下一条消息生效。' }, true);
            return;
        }
        if (a.type === 'context') {
            const { totalTokens, maxTokens } = await q.getContextUsage();
            if (typeof totalTokens !== 'number' || typeof maxTokens !== 'number')
                throw new Error('Context unavailable');
            if (this.query === q) this.patch({ context: { used: totalTokens, max: maxTokens } }, true);
            return;
        }
        if (a.type === 'reload-plugins' || a.type === 'reload-skills') {
            if (this.state.phase !== 'idle') throw new Error('Wait for Claude to finish first');
            const result = a.type === 'reload-plugins' ? await q.reloadPlugins() : await q.reloadSkills();
            if (this.query !== q) return;
            if (a.type === 'reload-skills') {
                const skills = names.parse(result.skills).map((s) => s.name);
                this.session().updateMetadata((m) => ({ ...m, skills }));
            } else {
                this.commands(result.commands);
                if (Array.isArray(result.agents))
                    this.patch({
                        agents: names
                            .parse(result.agents)
                            .slice(0, 128)
                            .map((item) => item.name),
                    });
                if (Number(result.error_count) > 0) this.patch({ notice: '部分插件重载失败，请检查本机插件设置。' });
            }
            return;
        }
        if (a.type !== 'refresh') throw new Error('Unsupported Claude operation');
        const result = await q.mcpServerStatus();
        const servers = z.array(z.object({ name, status: name })).parse(result.mcpServers);
        if (this.query === q) this.session().updateMetadata((m) => ({ ...m, mcpServers: servers }));
    }

    private commands(value: unknown) {
        if (Array.isArray(value))
            this.session().updateMetadata((m) => ({ ...m, slashCommands: names.parse(value).map((c) => c.name) }));
    }

    event(m: SDKMessage) {
        const tasks = this.state.tasks;
        if (m.type === 'user' && this.lastInput && m.uuid === this.lastInput.uuid) {
            this.patch({ delivery: { id: this.lastInput.id, status: 'received' } });
        } else if (m.type === 'result') {
            if (!this.lastInput && !this.awaiting.size && this.state.phase === 'idle') return;
            this.awaiting.clear();
            if (m.structured_output !== undefined || this.config.report) this.finishReport(m.structured_output);
            const success =
                m.subtype === 'success' &&
                !m.is_error &&
                !this.wasStopped() &&
                (!this.config.report || !!this.state.report);
            this.patch(
                {
                    phase: 'idle',
                    draft: undefined,
                    retryAt: undefined,
                    sourceTurnId: success ? this.lastInput?.uuid : undefined,
                    ...(this.lastInput && success
                        ? { delivery: { id: this.lastInput.id, status: 'received' as const } }
                        : {}),
                },
                true,
            );
        } else if (m.type === 'active_goal' && typeof m.session_id === 'string') {
            const condition = (m.value as { condition?: unknown } | null)?.condition;
            const sourceSessionId = m.session_id;
            if (m.value === null || (typeof condition === 'string' && condition.trim())) {
                this.session().updateAgentState((s) => ({
                    ...s,
                    agentGoalStatus: {
                        source: 'claude',
                        sourceSessionId,
                        observedAt: Date.now(),
                        ...(typeof condition === 'string'
                            ? { status: 'active' as const, text: condition, capabilities: { edit: true, clear: true } }
                            : { status: 'inactive' as const, reason: 'cleared' as const }),
                    },
                }));
            }
        } else if (m.type === 'conversation_reset') {
            this.review?.abort();
            this.lastInput = undefined;
            this.stopped = undefined;
            this.awaiting.clear();
            this.retiredRuns.clear();
            this.reviewed.clear();
            this.patch({
                sourceTurnId: undefined,
                delegation: undefined,
                generation: crypto.randomUUID(),
                phase: 'idle',
                tasks: [],
                draft: undefined,
                context: undefined,
                delivery: undefined,
                report: undefined,
            });
        } else if (m.type === 'stream_event') {
            const delta = (m.event as { delta?: { text?: unknown } })?.delta;
            const stream = m.event as { index?: number };
            if (!m.parent_tool_use_id && typeof delta?.text === 'string')
                this.delta(delta.text, String(stream.index ?? 0));
        } else if (m.type === 'assistant' && !m.parent_tool_use_id) {
            this.patch({ draft: undefined });
            const model = (m.message as { model?: unknown })?.model;
            if (typeof model === 'string' && model !== this.state.model && model !== '<synthetic>') {
                this.patch({ model });
                this.session().updateMetadata((s) => ({ ...s, currentModelCode: model }));
            }
        } else if (m.type === 'system') {
            switch (m.subtype) {
                case 'init':
                    if (typeof m.model === 'string') this.patch({ model: m.model });
                    break;
                case 'commands_changed':
                    this.commands(m.commands);
                    break;
                case 'task_started':
                case 'task_notification':
                case 'task_progress':
                case 'task_updated':
                    this.patch({
                        tasks: this.acceptTask(tasks, { ...m, ...(m.patch as object) }, m.subtype === 'task_started'),
                    });
                    break;
                case 'background_tasks_changed': {
                    if (!Array.isArray(m.tasks)) break;
                    const ids = new Set(m.tasks.map((t) => t?.task_id));
                    for (const task of tasks) {
                        if (task.status === 'background' && !ids.has(task.id)) {
                            this.retiredRuns.add(JSON.stringify([task.id, task.runId]));
                            if (this.retiredRuns.size > 512)
                                this.retiredRuns.delete(this.retiredRuns.values().next().value!);
                        }
                    }
                    let next = tasks.filter((t) => t.status !== 'background' || ids.has(t.id));
                    for (const item of m.tasks) next = this.acceptTask(next, item, true, true);
                    this.patch({ tasks: next });
                    break;
                }
                case 'session_state_changed':
                    this.patch({
                        phase:
                            this.awaiting.values().next().value ??
                            (m.state === 'requires_action' ? 'input' : m.state === 'idle' ? 'idle' : 'running'),
                        retryAt: undefined,
                    });
                    break;
                case 'api_retry':
                    this.patch({ phase: 'retry', retryAt: Date.now() + Number(m.retry_delay_ms ?? 0) });
                    break;
                case 'session_writes_lost':
                    this.patch({ notice: '本机写入失败，恢复会话可能缺少消息。' + String(m.error_code) }, true);
                    break;
                case 'worker_shutting_down':
                    this.patch({ phase: 'offline', capabilities: [] }, true);
                    break;
            }
        }
    }
}
