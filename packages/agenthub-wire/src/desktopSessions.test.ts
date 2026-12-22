import { expect, it } from 'vitest';
import { parseRpcRequest, parseRpcResponse, isRpcMethodReplayProtected, isLegacyRpcReadCompatibleMethod } from './rpc';
const identity = { provider: 'codex', id: 'a', cwd: '/project' };
it('requires a selected native source and the exact preview revision on claim', () => {
  expect(() => parseRpcRequest('desktop-session-claim', identity)).toThrow();
  expect(() => parseRpcRequest('desktop-session-preview', { ...identity, provider: 'other' })).toThrow();
  expect(isRpcMethodReplayProtected('desktop-session-claim')).toBe(true);
  expect(isLegacyRpcReadCompatibleMethod('desktop-session-preview')).toBe(false);
  expect(parseRpcRequest('desktop-session-preview', { ...identity, file: '/tmp' })).toEqual(identity);
  expect(() =>
    parseRpcResponse('desktop-session-preview', {
      revision: 'r',
      messages: [{ role: 'tool', text: 'x' }],
      truncated: false,
    }),
  ).toThrow();
});
it('accepts old and paginated catalog results', () => {
  const page = { type: 'success', threads: [] };
  expect(parseRpcResponse('codex-list-official-threads', page)).toEqual(page);
  const next = { ...page, nextCursor: 'next', failedProviders: ['claude'] };
  expect(parseRpcResponse('codex-list-official-threads', next)).toEqual(next);
});
