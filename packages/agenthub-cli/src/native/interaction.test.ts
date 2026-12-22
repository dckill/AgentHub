import { it, expect, vi } from 'vitest';
import { elicit } from './interaction';
it('rejects secrets, browser authentication, invalid numbers and forged enum values', async () => {
    const ask = vi.fn(async () => ({ n: '4', ok: 'false', scope: 'project' }));
    const form = {
        type: 'object',
        properties: {
            n: { type: 'integer', minimum: 2 },
            ok: { type: 'boolean' },
            scope: { type: 'string', enum: ['project'] },
        },
        required: ['n'],
    };
    for (const request of [
        { mode: 'url' },
        { requestedSchema: { type: 'object', properties: { password: { type: 'string' } } } },
    ]) {
        expect((await elicit(request, ask)).action).toBe('decline');
    }
    expect(ask).not.toHaveBeenCalled();
    expect((await elicit({ requested_schema: form }, ask)).content).toEqual({ n: 4, ok: false, scope: 'project' });
    for (const value of [{ n: '0' }, { n: '2', scope: 'all' }, {}])
        expect((await elicit({ requestedSchema: form }, async () => value as Record<string, string>)).action).toBe(
            'decline',
        );
});

it('declines sensitive defaults, links, hidden constraints and invalid scalar encodings', async () => {
    const ask = vi.fn(async () => ({ field: 'safe' }));
    for (const field of [
        { type: 'string', default: 'prefilled value' },
        { type: 'string', enum: ['https://example.org/login'] },
        { type: 'string', format: 'password' },
        { type: 'string', minLength: 12, maxLength: 2 },
        { type: 'number', minimum: 12, maximum: 2 },
    ])
        expect((await elicit({ requestedSchema: { type: 'object', properties: { field } } }, ask)).action).toBe(
            'decline',
        );
    expect(ask).not.toHaveBeenCalled();
    const requestedSchema = { type: 'object', properties: { field: { type: 'integer' } } };
    expect((await elicit({ requestedSchema }, async () => ({ field: '0x20' }))).action).toBe('decline');
});
