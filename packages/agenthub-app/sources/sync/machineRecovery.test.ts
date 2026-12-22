import { describe, expect, it, vi } from 'vitest';
import { verifyMachineRecovery } from './machineRecovery';
import { applyMachineEncryptedUpdate } from './machineEncryptedUpdate';
import { reconcileMachineSnapshot } from './machineSnapshot';

const metadata = { host: 'PC', platform: 'linux', homeDir: '/', agentHubCliVersion: '1.2', agentHubHomeDir: '/app' };
const preview = {
    registrationId: 'registration',
    registrationMetadata: 'AQ==',
    metadata: 'Ag==',
    daemonState: 'Aw==',
    metadataVersion: 10,
    daemonStateVersion: 140,
    dataEncryptionKey: 'sealed',
};
const daemonState = { startedWithCliVersion: '1.2' };
const encryption = (state: unknown, prior: unknown) => ({
    decryptEncryptionKey: vi.fn().mockResolvedValue(new Uint8Array(32)),
    openEncryption: vi.fn().mockResolvedValue({
        decrypt: vi.fn().mockResolvedValueOnce([metadata, state]).mockResolvedValueOnce([prior]),
    }),
});

describe('machine recovery', () => {
    it('requires both a usable key and a readable daemon state', async () => {
        const missing = encryption(daemonState, metadata);
        missing.decryptEncryptionKey.mockResolvedValue(null);
        expect(await verifyMachineRecovery(preview, missing)).toBeNull();
        expect(missing.openEncryption).not.toHaveBeenCalled();
        expect(await verifyMachineRecovery(preview, encryption(null, metadata))).toBeNull();
    });
    it('keeps a readable alias and commits only the registration reference and revisions', async () => {
        const result = await verifyMachineRecovery(
            preview,
            encryption(daemonState, { ...metadata, displayName: '家庭电脑' }),
        );
        expect(result?.commit).toEqual({
            registrationId: 'registration',
            metadataVersion: 10,
            daemonStateVersion: 140,
            keepMetadata: true,
        });
        expect((await verifyMachineRecovery(preview, encryption(daemonState, null)))?.commit.keepMetadata).toBe(false);
    });
    it('does not erase readable fields on null decryptions or advance their versions', async () => {
        const machine = {
            id: 'm',
            metadata,
            daemonState,
            metadataVersion: 1,
            daemonStateVersion: 1,
            active: true,
            activeAt: 1,
            updatedAt: 1,
            createdAt: 1,
            seq: 1,
        };
        const update = { version: 2, value: 'cipher' };
        expect(
            await applyMachineEncryptedUpdate({
                machine,
                update: { t: 'update-machine', machineId: 'm', metadata: update, daemonState: update },
                encryption: { decryptMetadata: async () => null, decryptDaemonState: async () => null },
                assertCurrent: vi.fn(),
            }),
        ).toEqual(machine);
        expect(
            reconcileMachineSnapshot({
                rawMachineIds: ['m'],
                existingMachines: { m: machine },
                failedMachineIds: [],
                decryptedMachines: [{ ...machine, metadata: null, daemonState: null }],
            }),
        ).toEqual([machine]);
    });
});
