import { describe, expect, it } from 'vitest';
import { resolveMessageModeMeta } from './messageMeta';

describe('resolveMessageModeMeta', () => {
    it('sends explicit permission and model keys', () => {
        const meta = resolveMessageModeMeta({
            permissionMode: 'read-only',
            modelMode: 'gpt-5-high',
            effortLevel: 'high',
            metadata: null,
        } as any);

        expect(meta).toEqual({
            permissionMode: 'read-only',
            model: 'gpt-5-high',
            effort: 'high',
        });
    });

    it('forces bypass permissions in sandbox when mode is default', () => {
        const meta = resolveMessageModeMeta({
            permissionMode: 'default',
            modelMode: null,
            effortLevel: null,
            metadata: {
                sandbox: { enabled: true },
            },
        } as any);

        expect(meta).toEqual({
            permissionMode: 'bypassPermissions',
            model: null,
            effort: null,
        });
    });

    it('keeps default permissions when sandbox is disabled', () => {
        const meta = resolveMessageModeMeta({
            permissionMode: null,
            modelMode: 'default',
            effortLevel: 'medium',
            metadata: {
                sandbox: null,
            },
        } as any);

        expect(meta).toEqual({
            permissionMode: 'default',
            model: null,
            effort: 'medium',
        });
    });
});

describe('session composer and outgoing modes', () => {
    const metadata = {
        flavor: 'codex',
        host: 'pc',
        path: '/p',
        currentModelCode: 'custom-model',
        currentThoughtLevelCode: 'medium',
        models: [{ code: 'custom-model', value: 'Custom' }],
    };
    it('uses reported model and effort without granting unselected YOLO', () => {
        expect(resolveMessageModeMeta({ metadata: { ...metadata, currentOperatingModeCode: 'yolo' } })).toEqual({
            permissionMode: 'default',
            model: 'custom-model',
            effort: 'medium',
        });
    });
    it.each(['default', 'safe-yolo', 'read-only', 'yolo'])(
        'keeps explicit Codex %s across resume',
        (permissionMode) => {
            expect(
                resolveMessageModeMeta({ metadata, permissionMode, modelMode: 'default', effortLevel: 'high' }),
            ).toEqual({ permissionMode, model: null, effort: 'high' });
        },
    );
    it('preserves explicit Claude settings', () => {
        expect(
            resolveMessageModeMeta({
                metadata: { host: 'pc', path: '/p', flavor: 'claude' },
                permissionMode: 'bypassPermissions',
                modelMode: 'sonnet',
                effortLevel: 'high',
            }),
        ).toEqual({ permissionMode: 'bypassPermissions', model: 'sonnet', effort: 'high' });
    });
});
