import { describe, expect, it, vi } from 'vitest';
import { archiveSessionOnServer } from './sessionArchiveFallback';

describe('archiveSessionOnServer', () => {
  it('posts an authenticated archive request with encoded session id', async () => {
    const request = vi.fn().mockResolvedValue({ ok: true, status: 200 });

    await expect(archiveSessionOnServer({
      serverUrl: 'https://server.test',
      sessionId: 'session/one',
      token: 'token-1',
      request,
    })).resolves.toEqual({ ok: true });
    expect(request).toHaveBeenCalledWith(
      'https://server.test/v1/sessions/session%2Fone/archive',
      { method: 'POST', signal: expect.any(AbortSignal), headers: { Authorization: 'Bearer token-1' } },
    );
  });

  it('carries encrypted archived metadata with an expected version for atomic fallback', async () => {
    const request = vi.fn().mockResolvedValue({ ok: true, status: 200 });

    await expect(archiveSessionOnServer({
      serverUrl: 'https://server.test',
      sessionId: 'session-1',
      token: 'token-1',
      metadata: 'encrypted-archived-metadata',
      expectedMetadataVersion: 7,
      request,
    })).resolves.toEqual({ ok: true });

    expect(request).toHaveBeenCalledWith(
      'https://server.test/v1/sessions/session-1/archive',
      {
        method: 'POST',
        signal: expect.any(AbortSignal),
        headers: {
          Authorization: 'Bearer token-1',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          metadata: 'encrypted-archived-metadata',
          expectedMetadataVersion: 7,
        }),
      },
    );
  });

  it('reports HTTP failures without claiming archive success', async () => {
    const request = vi.fn().mockResolvedValue({ ok: false, status: 503 });

    await expect(archiveSessionOnServer({
      serverUrl: 'https://server.test',
      sessionId: 'session-1',
      token: 'token-1',
      request,
    })).resolves.toEqual({ ok: false, reason: 'http', status: 503 });
  });

  it('reports network failures without throwing from process-exit cleanup', async () => {
    const request = vi.fn().mockRejectedValue(new Error('offline'));

    await expect(archiveSessionOnServer({
      serverUrl: 'https://server.test',
      sessionId: 'session-1',
      token: 'token-1',
      request,
    })).resolves.toEqual({ ok: false, reason: 'network' });
  });
});

it('bounds an unanswered archive so a resume cannot wait forever', async () => {
  const request = vi.fn().mockResolvedValue({ ok: true, status: 200 });
  await archiveSessionOnServer({ serverUrl: 'https://server.test', sessionId: 's', token: 'token', request });
  expect(request.mock.calls[0][1].signal).toBeInstanceOf(AbortSignal);
});

it.each([200,404])('keeps the runner fence on metadata conflict, status %i',async status=>{
  const request = vi.fn().mockResolvedValueOnce({ok:false,status:409}).mockResolvedValueOnce({ok:status===200,status});
  const result = await archiveSessionOnServer({serverUrl:'https://server.test',sessionId:'s',token:'t',metadata:'stale',
    expectedMetadataVersion:3,runnerEpoch:4,request});
  expect(request).toHaveBeenCalledTimes(2);
  expect(JSON.parse(request.mock.calls[1][1].body)).toEqual({runnerEpoch:4});
  expect(result.ok).toBe(status===200);
  if(result.ok)expect(result.metadataSkipped).toBe(true);
});
