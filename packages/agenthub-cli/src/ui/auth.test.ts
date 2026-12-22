import { describe, expect, it, vi } from 'vitest';
import { createDataKeyCredentials, resolveDataKeyMachineKey, resolveMachineId } from './auth';

describe('mobile authentication credential lifecycle', () => {
    it('preserves the rotated refresh token for V2 data-key credentials', () => {
        const credentials = createDataKeyCredentials(
            new Uint8Array([1, 2]),
            new Uint8Array([3, 4]),
            'access-token',
            'refresh-token',
        );

        expect(credentials).toMatchObject({
            token: 'access-token',
            refreshToken: 'refresh-token',
            encryption: { type: 'dataKey' },
        });
    });

    it('preserves the existing machine encryption key when re-authenticating the same account', () => {
        const publicKey = new Uint8Array([1, 2]);
        const existingMachineKey = new Uint8Array([3, 4]);
        const createMachineKey = vi.fn(() => new Uint8Array([5, 6]));

        expect(resolveDataKeyMachineKey({
            encryption: { type: 'dataKey', publicKey, machineKey: existingMachineKey },
            token: 'expired-token',
        }, publicKey, createMachineKey)).toBe(existingMachineKey);
        expect(createMachineKey).not.toHaveBeenCalled();
    });

    it('creates a new machine encryption key when authentication changes accounts', () => {
        const createMachineKey = vi.fn(() => new Uint8Array([5, 6]));

        expect(resolveDataKeyMachineKey({
            encryption: {
                type: 'dataKey',
                publicKey: new Uint8Array([1, 2]),
                machineKey: new Uint8Array([3, 4]),
            },
            token: 'expired-token',
        }, new Uint8Array([9, 9]), createMachineKey)).toEqual(new Uint8Array([5, 6]));
        expect(createMachineKey).toHaveBeenCalledOnce();
    });

    it('keeps the existing machine ID during ordinary re-authentication', () => {
        const createMachineId = vi.fn(() => 'new-machine');

        expect(resolveMachineId('existing-machine', createMachineId)).toBe('existing-machine');
        expect(createMachineId).not.toHaveBeenCalled();
    });

    it('creates a machine ID only for first-time or explicitly cleared authentication', () => {
        const createMachineId = vi.fn(() => 'new-machine');

        expect(resolveMachineId(undefined, createMachineId)).toBe('new-machine');
        expect(createMachineId).toHaveBeenCalledOnce();
    });
});
