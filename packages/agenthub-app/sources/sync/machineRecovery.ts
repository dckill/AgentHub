import type { MachineRecoveryCommit, MachineRecoveryPreview } from '@artsum/agenthub-wire';
import { decodeBase64 } from '@/encryption/base64';
import type { Encryption } from './encryption/encryption';
import { MachineMetadataSchema } from './storageTypes';

export async function verifyMachineRecovery(
    preview: MachineRecoveryPreview,
    encryption: Pick<Encryption, 'decryptEncryptionKey' | 'openEncryption'>,
) {
    const key = preview.dataEncryptionKey ? await encryption.decryptEncryptionKey(preview.dataEncryptionKey) : null;
    if (preview.dataEncryptionKey && key?.length !== 32) return null;
    // Never install a candidate cipher or consult the version cache before confirmation.
    const cipher = await encryption.openEncryption(key);
    const [registration, state] = await cipher.decrypt([
        decodeBase64(preview.registrationMetadata),
        decodeBase64(preview.daemonState),
    ]);
    const fresh = MachineMetadataSchema.safeParse(registration);
    if (
        !fresh.success ||
        !state ||
        typeof state !== 'object' ||
        typeof state.startedWithCliVersion !== 'string' ||
        !state.startedWithCliVersion
    )
        return null;
    const [stored] = await cipher.decrypt([decodeBase64(preview.metadata)]);
    const previous = MachineMetadataSchema.safeParse(stored);
    const commit: MachineRecoveryCommit = {
        registrationId: preview.registrationId,
        metadataVersion: preview.metadataVersion,
        daemonStateVersion: preview.daemonStateVersion,
        keepMetadata: previous.success && previous.data.host === fresh.data.host,
    };
    return { host: fresh.data.host, version: state.startedWithCliVersion, commit };
}
