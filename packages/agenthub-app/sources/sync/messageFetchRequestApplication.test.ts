import { describe, expect, it, vi } from 'vitest';
import {
    runMessageFetchRequestApplication,
    type MessageFetchRequestApplicationParams,
} from './messageFetchRequestApplication';

type Request = { signal: AbortSignal; assertCurrent: () => void };

function baseParams(): MessageFetchRequestApplicationParams<Request> {
    return {
        sessionId: 'session-1',
        request: { signal: new AbortController().signal, assertCurrent: vi.fn() },
        getSessionEncryption: () => ({}),
        getLastSeq: () => 10,
        hasLocalMessages: () => true,
        pages: {} as MessageFetchRequestApplicationParams<Request>['pages'],
        onMissingEncryption: vi.fn(),
        onCompleted: vi.fn(),
        runPages: vi.fn(async () => 3),
    };
}

describe('runMessageFetchRequestApplication', () => {
    it('fails closed and reports a retryable missing encryption state', async () => {
        const params = baseParams();
        params.getSessionEncryption = () => null;

        await expect(runMessageFetchRequestApplication(params)).rejects.toThrow(
            'Session encryption not ready for session-1',
        );
        expect(params.onMissingEncryption).toHaveBeenCalledWith('Session encryption not ready for session-1');
        expect(params.runPages).not.toHaveBeenCalled();
    });

    it('selects catch-up mode and reports the processed count after the page runner succeeds', async () => {
        const params = baseParams();

        await expect(runMessageFetchRequestApplication(params)).resolves.toBeUndefined();
        expect(params.runPages).toHaveBeenCalledWith(
            expect.objectContaining({
                mode: 'catchup',
                sessionId: 'session-1',
                initialAfterSeq: 10,
                request: params.request,
            }),
        );
        expect(params.onCompleted).toHaveBeenCalledWith('catchup', 3);
    });
});

it('reloads the latest page after cached history was evicted even with a saved cursor', async () => {
    const params = baseParams();
    params.hasLocalMessages = () => false;
    params.runPages = undefined;
    const fetchPage = vi.fn().mockResolvedValue({ messages: [{ seq: 42 }], hasMore: true });
    const setFirstSeq = vi.fn();
    const setLastSeq = vi.fn();
    const setHasMoreBefore = vi.fn();
    params.pages = {
        fetchPage,
        setFirstSeq,
        setLastSeq,
        setHasMoreBefore,
        currentFirstSeq: () => 1,
        currentLastSeq: () => 10,
        processPage: vi.fn().mockResolvedValue({
            minSeq: 42,
            maxSeq: 42,
            normalizedMessages: [{ id: 'restored' }],
            lifecycleThinkingState: null,
        }),
        applyMessages: vi.fn(),
        applyHistoryState: vi.fn(),
        applyLifecycleThinkingState: vi.fn(),
        markLoaded: vi.fn(),
        recordSuccess: vi.fn(),
        logStalled: vi.fn(),
    };
    await runMessageFetchRequestApplication(params);
    expect(fetchPage).toHaveBeenCalledWith(
        '/v3/sessions/session-1/messages?direction=backward&limit=100',
        params.request,
    );
    expect(params.pages.applyMessages).toHaveBeenCalledWith([{ id: 'restored' }]);
    expect(setFirstSeq).toHaveBeenCalledWith(42);
    expect(setLastSeq).toHaveBeenCalledWith(42);
    expect(setHasMoreBefore).toHaveBeenCalledWith(true);
});
