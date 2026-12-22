import { RpcRejected } from '../api/rpc/RpcRejected';
import { randomUUID } from 'node:crypto';
import {
    NativeActionRequestSchema,
    NativeReportSchema,
    NativeRuntimeSchema,
    type NativeAction,
    type NativeActionReceipt,
    type NativeConfig,
    type NativeRuntime,
    type NativeTask,
} from '@artsum/agenthub-wire';
import type { ApiSessionClient } from '@/api/apiSession';

export const active = (t: NativeTask) => t.status === 'running' || t.status === 'background';

export function reduceTask(tasks: NativeTask[], next: NativeTask): NativeTask[] {
    const prev = tasks.find((t) => t.id === next.id);
    // Run IDs are opaque. A different run is installed only by the
    // provider adapter after an authoritative start or snapshot.
    if (prev?.runId && next.runId !== prev.runId) return tasks;
    if (prev && prev.runId === next.runId && !active(prev) && active(next)) return tasks;
    const updated = [...tasks.filter((t) => t.id !== next.id), next];
    return [...updated.filter((t) => !active(t)), ...updated.filter(active)].slice(-128);
}

export function reportSchema(kind: NonNullable<NativeConfig['report']>) {
    return {
        type: 'object',
        additionalProperties: false,
        required: ['summary', 'passed', 'findings'],
        properties: {
            summary: {
                type: 'string',
                description: kind === 'tests' ? 'Tests executed and their results' : 'Review scope and conclusions',
            },
            passed: { type: 'boolean' },
            findings: { type: 'array', items: { type: 'string' } },
        },
    };
}

export class Runtime {
    private flushing?: NodeJS.Timeout;
    private draftItem?: string;
    private busy = false;
    private refreshInProgress = false;
    private closed = false;
    private owner?: ApiSessionClient;
    private execute?: (
        action: NativeAction,
        reauthorize?: () => Promise<boolean>,
    ) => Promise<void | NativeActionReceipt>;
    state: NativeRuntime;
    constructor(
        provider: NativeRuntime['provider'],
        readonly session: () => ApiSessionClient,
    ) {
        this.state = { generation: randomUUID(), provider, phase: 'idle', capabilities: [], tasks: [] };
    }

    bind(
        capabilities: NativeAction['type'][],
        execute: (action: NativeAction, reauthorize?: () => Promise<boolean>) => Promise<void | NativeActionReceipt>,
    ) {
        this.execute = execute;
        this.attach();
        this.patch({ capabilities }, true);
    }

    attach() {
        if (this.closed || !this.execute || this.owner === this.session()) return;
        this.owner?.rpcHandlerManager.unregisterHandler('native-action');
        const owner = (this.owner = this.session());
        owner.rpcHandlerManager.registerHandler('native-action', async (raw, reauthorize) => {
            const { generation, action } = NativeActionRequestSchema.parse(raw);
            if (
                this.closed ||
                owner !== this.session() ||
                this.state.generation !== generation ||
                !this.state.capabilities.includes(action.type)
            )
                throw new RpcRejected('Runtime action unavailable or stale');
            if (action.type === 'refresh') {
                if (this.refreshInProgress) throw new RpcRejected('Refresh in progress');
                this.refreshInProgress = true;
                try {
                    await this.execute!(action);
                    return { ok: true };
                } finally {
                    this.refreshInProgress = false;
                }
            }
            if (this.busy) throw new RpcRejected('Another native action is in progress');
            this.busy = true;
            try {
                const receipt = await this.execute!(action, async () => {
                    if (!reauthorize || !(await reauthorize())) return false;
                    return !this.closed && this.session() === owner && this.state.generation === generation;
                });
                return { ok: true, ...receipt };
            } finally {
                this.busy = false;
            }
        });
        this.flush();
    }

    patch(update: Partial<NativeRuntime>, immediate = false) {
        if (this.closed) return;
        const parsed = NativeRuntimeSchema.safeParse({ ...this.state, ...update });
        if (!parsed.success) return;
        if (update.delivery) this.session().recordInputDelivery?.(update.delivery);
        if ('draft' in update) this.draftItem = undefined;
        this.state = parsed.data;
        if (immediate) this.flush();
        else if (!this.flushing) this.flushing = setTimeout(() => this.flush(), 250);
    }

    private flush() {
        clearTimeout(this.flushing);
        this.flushing = undefined;
        const native = { ...this.state, observedAt: Date.now() };
        const session = this.session();
        if (session.updateNativeState) session.updateNativeState(native);
        else session.updateAgentState((s) => ({ ...s, native }));
    }

    delta(text: string, itemId?: string) {
        if (!text || this.closed) return;
        const previous = this.draftItem === itemId ? (this.state.draft ?? '') : '';
        this.draftItem = itemId;
        this.state = { ...this.state, draft: (previous + text).slice(-4096) };
        if (!this.flushing) this.flushing = setTimeout(() => this.flush(), 250);
    }

    clearDraft(itemId?: string) {
        if (!this.draftItem || this.draftItem === itemId) this.patch({ draft: undefined });
    }

    finishReport(value: unknown) {
        const report = NativeReportSchema.safeParse(value);
        if (report.success) this.patch({ report: report.data });
        else this.patch({ report: undefined, notice: '结果未通过结构校验，已停止自动处理。' });
    }

    close() {
        if (this.closed) return;
        this.patch(
            {
                phase: 'offline',
                capabilities: [],
                draft: undefined,
                queue: undefined,
                terminals: undefined,
                tasks: this.state.tasks.map((t) => (active(t) ? { ...t, status: 'lost' } : t)),
            },
            true,
        );
        this.closed = true;
        this.owner?.rpcHandlerManager.unregisterHandler('native-action');
    }
}
