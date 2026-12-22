export type OutboxMessage = {
    localId: string;
    content: string;
    groupId?: string;
    failure?: 'blocked' | 'retry';
};

type OutboxStorage = {
    getString(key: string): string | undefined;
    set(key: string, value: string): void;
    delete(key: string): void;
};

export class OutboxService {
    private listeners = new Set<() => void>();
    private revision = 0;
    subscribe = (listener: () => void) => {
        this.listeners.add(listener);
        return () => this.listeners.delete(listener);
    };
    version = () => this.revision;

    private notify() {
        this.revision++;
        for (const listener of this.listeners) listener();
    }

    snapshot(sessionId: string) {
        const queue = this.pending.get(sessionId) ?? [];
        const state = this.abortControllers.has(sessionId) ? 'sending' : (queue[0]?.failure ?? 'queued');
        return { ids: [...new Set(queue.map((item) => item.groupId ?? item.localId))], state };
    }

    markError(sessionId: string, failure: OutboxMessage['failure']) {
        const first = this.pending.get(sessionId)?.[0];
        if (first) first.failure = failure;
        this.persist();
    }

    discard(sessionId: string, id: string) {
        const queue = this.pending.get(sessionId);
        if (!queue || this.abortControllers.has(sessionId)) return false;
        const remaining = queue.filter((item) => (item.groupId ?? item.localId) !== id);
        if (remaining.length === queue.length) return false;
        if (remaining.length) this.pending.set(sessionId, remaining);
        else this.pending.delete(sessionId);
        this.persist();
        return true;
    }

    private actions = new Map<
        string,
        { kind: 'archive' | 'delete'; seq: number } | { kind: 'release'; seq: number; expectedEpoch: number }
    >();

    deferRelease(sessionId: string, seq: number, expectedEpoch: number) {
        this.actions.set(sessionId, { kind: 'release', seq, expectedEpoch });
        this.saveActions();
    }

    action(sessionId: string) {
        return this.actions.get(sessionId);
    }

    deferAction(sessionId: string, kind: 'archive' | 'delete', seq: number) {
        this.actions.set(sessionId, { kind, seq });
        this.saveActions();
    }

    cancelAction(sessionId: string) {
        if (this.actions.delete(sessionId)) this.saveActions();
    }

    private saveActions() {
        if (this.actions.size) this.disk?.set(this.key + ':actions', JSON.stringify([...this.actions]));
        else this.disk?.delete(this.key + ':actions');
        this.notify();
    }

    private disk?: OutboxStorage;
    private key = '';

    attach(disk: OutboxStorage, scope: string): string[] {
        for (const controller of this.abortControllers.values()) controller.abort();
        this.abortControllers.clear();
        this.disk = disk;
        this.key = 'encrypted-outbox-v1:' + scope;
        this.pending.clear();
        this.actions.clear();
        try {
            const entries = JSON.parse(disk.getString(this.key + ':actions') ?? '[]');
            for (const [id, action] of entries) {
                const supported =
                    ['archive', 'delete'].includes(action?.kind) ||
                    (action?.kind === 'release' &&
                        Number.isSafeInteger(action.expectedEpoch) &&
                        action.expectedEpoch >= 0);
                if (typeof id === 'string' && supported && Number.isSafeInteger(action.seq)) {
                    this.actions.set(id, action);
                }
            }
        } catch {
            this.actions.clear();
        }
        const raw = disk.getString(this.key);
        try {
            const entries: unknown = JSON.parse(raw ?? '[]');
            if (!Array.isArray(entries)) return [];
            for (const entry of entries) {
                if (!Array.isArray(entry)) continue;
                const [id, messages] = entry;
                if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(id) || !Array.isArray(messages)) continue;
                const valid = messages.filter(
                    (message) =>
                        typeof message?.localId === 'string' &&
                        message.localId &&
                        typeof message.content === 'string' &&
                        message.content,
                );
                if (valid.length) this.pending.set(id, valid);
            }
        } catch {
            console.warn('Unable to restore pending encrypted messages');
        } finally {
            this.notify();
        }
        return [...this.pending.keys()];
    }

    private persist() {
        this.notify();
        if (!this.disk) return;
        if (this.pending.size === 0) this.disk.delete(this.key);
        else this.disk.set(this.key, JSON.stringify([...this.pending]));
    }

    private pending = new Map<string, OutboxMessage[]>();
    private abortControllers = new Map<string, AbortController>();

    enqueue(sessionId: string, message: OutboxMessage) {
        this.enqueueGroup(sessionId, [message]);
    }

    enqueueGroup(sessionId: string, messages: OutboxMessage[]) {
        if (!messages.length) return;
        if (messages.length > 100) throw new Error('Message group exceeds the batch limit');
        const queue = this.pending.get(sessionId) ?? [];
        const groupId = messages[messages.length - 1].localId;
        const start = queue.length;
        for (const message of messages) queue.push(messages.length === 1 ? message : { ...message, groupId });
        this.pending.set(sessionId, queue);
        try {
            this.persist();
        } catch (error) {
            queue.length = start;
            if (!queue.length) this.pending.delete(sessionId);
            this.notify();
            throw error;
        }
    }

    getPending(sessionId: string): OutboxMessage[] | undefined {
        return this.pending.get(sessionId);
    }

    deletePending(sessionId: string) {
        this.pending.delete(sessionId);
        this.persist();
    }

    pendingSessionIds(): string[] {
        return [...this.pending.keys()].filter((id) => this.pending.get(id)?.length);
    }

    hasPending(): boolean {
        if (this.abortControllers.size > 0) {
            return true;
        }
        for (const messages of this.pending.values()) {
            if (messages.length > 0) {
                return true;
            }
        }
        return false;
    }

    startSend(sessionId: string): AbortController {
        const controller = new AbortController();
        this.abortControllers.set(sessionId, controller);
        this.notify();
        return controller;
    }

    finishSend(sessionId: string, controller: AbortController) {
        if (this.abortControllers.get(sessionId) === controller) {
            this.abortControllers.delete(sessionId);
            this.persist();
        }
    }

    failAll(detach = false): string[] {
        for (const controller of this.abortControllers.values()) {
            controller.abort();
        }
        this.abortControllers.clear();

        const sessionIds: string[] = [];
        for (const [sessionId, pending] of this.pending) {
            if (pending.length === 0) {
                continue;
            }
            pending.length = 0;
            this.pending.delete(sessionId);
            sessionIds.push(sessionId);
        }
        this.pending.clear();
        if (detach) {
            // Do not leave the previous account attached if either disk
            // operation fails. Subscribers see one fully detached snapshot.
            const disk = this.disk;
            const key = this.key;
            this.disk = undefined;
            this.key = '';
            this.actions.clear();
            const errors: unknown[] = [];
            for (const entry of [key, key + ':actions']) {
                try {
                    disk?.delete(entry);
                } catch (error) {
                    errors.push(error);
                }
            }
            this.notify();
            if (errors.length === 1) throw errors[0];
            if (errors.length > 1) throw new AggregateError(errors, 'Failed to remove queued actions');
        } else {
            this.persist();
        }
        return sessionIds;
    }

    clearSession(sessionId: string) {
        this.cancelAction(sessionId);
        this.abortControllers.get(sessionId)?.abort();
        this.abortControllers.delete(sessionId);
        this.pending.delete(sessionId);
        this.persist();
    }
}
