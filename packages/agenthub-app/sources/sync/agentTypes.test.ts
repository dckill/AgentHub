import { describe, expect, it } from 'vitest';
import { coerceSupportedClientAgent, isSupportedClientAgent, SUPPORTED_CLIENT_AGENTS } from './agentTypes';

describe('agentTypes', () => {
    it('exposes only Claude Code and Codex as supported client agents', () => {
        expect(SUPPORTED_CLIENT_AGENTS).toEqual(['claude', 'codex']);
        expect(isSupportedClientAgent('claude')).toBe(true);
        expect(isSupportedClientAgent('codex')).toBe(true);
        expect(isSupportedClientAgent('legacy-provider')).toBe(false);
        expect(isSupportedClientAgent('unknown')).toBe(false);
    });

    it('coerces legacy or unknown agent values to Claude Code', () => {
        expect(coerceSupportedClientAgent('legacy-provider')).toBe('claude');
        expect(coerceSupportedClientAgent('unknown')).toBe('claude');
        expect(coerceSupportedClientAgent(null)).toBe('claude');
    });
});

it('reads a historical message as text without making its provider launchable', async () => {
    const { normalizeRawMessage, RawRecordSchema } = await import('./typesRaw');
    const { parseRpcRequest } = await import('@artsum/agenthub-wire');
    const provider = 'opencode';
    const record = RawRecordSchema.parse({
        role: 'agent',
        content: {
            type: 'acp',
            provider,
            data: { type: 'message', message: 'archived text' },
        },
    });
    expect(normalizeRawMessage('id', null, 1, record)?.content).toMatchObject([
        { type: 'text', text: 'archived text' },
    ]);
    expect(isSupportedClientAgent(provider)).toBe(false);
    expect(() => parseRpcRequest('spawn-agenthub-session', { directory: '/tmp', agent: provider })).toThrow();
});
