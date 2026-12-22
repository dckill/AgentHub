export type CodexTurnSteerClient = {
    hasSteerableActiveTurn: () => boolean;
    steerActiveTurn: (
        prompt: string,
        opts?: { clientUserMessageId?: string | null },
    ) => Promise<{ steered: true; turnId: string } | { steered: false; reason: string; error?: unknown }>;
};

export type CodexMessageQueue<TMode> = {
    size?: () => number;
    push: (message: string, mode: TMode, opts?: { separate: boolean }) => void;
};

// Serialize only routing decisions, never a full model turn or approvals.
const routes = new WeakMap<object, { tail: Promise<void> }>();

export function cancelCodexRoutes(queue: object) {
    routes.delete(queue);
}

export function hasPendingCodexRoutes(queue: object) {
    return routes.has(queue);
}

export function routeCodexUserMessage<TMode>(opts: {
    client: CodexTurnSteerClient;
    queue: CodexMessageQueue<TMode>;
    text: string;
    mode: TMode;
    clientUserMessageId?: string | null;
    forceQueue?: boolean;
}): Promise<'steered' | 'queued' | 'unconfirmed' | 'failed' | 'cancelled'> {
    const lane = routes.get(opts.queue) ?? { tail: Promise.resolve() };
    routes.set(opts.queue, lane);
    const current = () => routes.get(opts.queue) === lane;
    const result = lane.tail.then(async (): Promise<'steered' | 'queued' | 'unconfirmed' | 'failed' | 'cancelled'> => {
        if (!current()) return 'cancelled' as const;
        if (!opts.forceQueue && !opts.queue.size?.() && opts.client.hasSteerableActiveTurn()) {
            const result = await opts.client.steerActiveTurn(opts.text, {
                clientUserMessageId: opts.clientUserMessageId,
            });
            if (!current()) return 'cancelled' as const;
            if (result.steered) {
                return 'steered';
            }
            if (result.reason === 'failed') return 'failed';
            if (result.reason !== 'rejected' && result.reason !== 'no-active-turn') return 'unconfirmed';
        }

        if (opts.forceQueue) opts.queue.push(opts.text, opts.mode, { separate: true });
        else opts.queue.push(opts.text, opts.mode);
        return 'queued' as const;
    });
    const tail = result.then(
        () => {},
        () => {},
    );
    lane.tail = tail;
    void tail.then(() => {
        if (current() && lane.tail === tail) routes.delete(opts.queue);
    });
    return result;
}
