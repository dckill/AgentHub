import { describe, expect, it, vi } from 'vitest';
import { createSessionSnapshotPageFetcher } from './sessionSnapshotPageRequest';

describe('session snapshot page request', () => {
    it('encodes the cursor and maps the API pagination payload', async () => {
        const request = vi.fn().mockResolvedValue({
            data: { sessions: [{ id: 's1' }], nextCursor: 'next', hasNext: true },
        });
        const fetchPage = createSessionSnapshotPageFetcher({ token: 'token' } as never, request);
        const signal = new AbortController().signal;

        await expect(fetchPage('a/b?', signal)).resolves.toEqual({
            items: [{ id: 's1' }], nextCursor: 'next', hasNext: true,
        });
        expect(request).toHaveBeenCalledWith(
            { token: 'token' },
            '/v2/sessions?limit=200&cursor=a%2Fb%3F',
            { signal },
        );
    });
});
