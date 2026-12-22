/** All machine fields remain opaque to the server. Only the account client opens them. */
export type MachineRecoveryPreview = {
    registrationId: string;
    dataEncryptionKey: string | null;
    registrationMetadata: string;
    metadata: string;
    daemonState: string;
    metadataVersion: number;
    daemonStateVersion: number;
};

export type MachineRecoveryCommit = Pick<MachineRecoveryPreview, 'registrationId' | 'metadataVersion' | 'daemonStateVersion'> & {
    keepMetadata: boolean;
};
