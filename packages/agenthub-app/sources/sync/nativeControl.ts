import type { NativeTask } from '@artsum/agenthub-wire';

interface Owner {
    account: number | null;
    epoch?: number;
    generation?: string;
    controller: boolean;
    active: boolean;
}

export function canControlRuntime(before: Owner, after: Owner) {
    return (
        before.account !== null &&
        before.account === after.account &&
        before.epoch !== undefined &&
        before.epoch === after.epoch &&
        !!before.generation &&
        before.generation === after.generation &&
        before.controller &&
        after.controller &&
        before.active &&
        after.active
    );
}

export function orderTasks(tasks: NativeTask[]) {
    const seen = new Set<string>();
    const ids = new Set(tasks.map((task) => task.id));
    const rows: { task: NativeTask; depth: number }[] = [];
    function visit(task: NativeTask, depth: number) {
        if (seen.has(task.id)) return;
        seen.add(task.id);
        rows.push({ task, depth });
        for (const child of tasks) if (child.parentId === task.id) visit(child, depth + 1);
    }
    for (const task of tasks) if (!task.parentId || !ids.has(task.parentId)) visit(task, 0);
    for (const task of tasks) visit(task, 0);
    return rows;
}

export function shiftQueue(ids: string[], index: number) {
    const next = ids.slice();
    if (index > 0 && index < ids.length) [next[index - 1], next[index]] = [ids[index], ids[index - 1]];
    return next;
}

// Keep only digests of ambiguous submissions while the app is alive, even
// when the user dismisses the sheet. Confirmed new submissions get new IDs.
export class QueueIntents {
    private entries = new Map<string, string>();
    reserve(key: string, create: () => string) {
        const prior = this.entries.get(key);
        if (prior) return prior;
        if (this.entries.size >= 128) throw new Error('Too many unresolved actions');
        const id = create();
        this.entries.set(key, id);
        return id;
    }
    settle(id: string) {
        for (const [key, value] of this.entries) if (id === value) this.entries.delete(key);
    }
}

export function nativeReceiptRejected(error: unknown) {
    const code = (error as { remoteCode?: string } | null)?.remoteCode;
    return !!code && ['INVALID_REQUEST', 'CONTROL_DENIED', 'EXPIRED', 'METHOD_NOT_FOUND'].includes(code);
}
