import { Modal } from '@/modal/ModalManager';
import { sessionControlStore } from './sessionControlStore';

type Cleanup = () => void;

export type ShutdownAccountOptions = {
    endAccount: Cleanup;
    removeAppStateListener: Cleanup;
    cancelStartupSyncs: Cleanup | null;
    clearStartupSyncs: Cleanup;
    stopAccountSyncs: Cleanup;
    stopBackgroundWatchdog: () => Promise<void>;
    failOutbox: Cleanup;
    clearMessageIngest: Cleanup;
    resetActivityAccumulator: Cleanup;
    clearSyncMaps: Cleanup;
    clearRetryGuards: Cleanup;
    clearPagination: Cleanup;
    clearMissingSessionRefreshes: Cleanup;
    clearDataKeys: Cleanup;
    clearEncryptionCache: Cleanup;
    resetPendingSettings: Cleanup;
    resetGitStatus: Cleanup;
    clearProjectManager: Cleanup;
    clearFileSearchCache: Cleanup;
    resetFileTransfers: Cleanup;
    resetSocket: Cleanup;
    resetStorage: Cleanup;
    clearCredentials: Cleanup;
};

export async function shutdownAccount(options: ShutdownAccountOptions): Promise<void> {
    const errors: unknown[] = [];
    const run = (cleanup: Cleanup | null) => {
        try {
            cleanup?.();
        } catch (error) {
            errors.push(error);
        }
    };

    // Invalidate the generation before cancelling any pending UI promises.
    run(options.endAccount);
    run(() => Modal.hideAll());
    run(() => sessionControlStore.getState().clear());
    run(options.removeAppStateListener);
    run(options.cancelStartupSyncs);
    run(options.clearStartupSyncs);
    run(options.stopAccountSyncs);
    try {
        await options.stopBackgroundWatchdog();
    } catch (error) {
        errors.push(error);
    }
    run(options.failOutbox);
    run(options.clearMessageIngest);
    run(options.resetActivityAccumulator);
    run(options.clearSyncMaps);
    run(options.clearRetryGuards);
    run(options.clearPagination);
    run(options.clearMissingSessionRefreshes);
    run(options.clearDataKeys);
    run(options.clearEncryptionCache);
    run(options.resetPendingSettings);
    run(options.resetGitStatus);
    run(options.clearProjectManager);
    run(options.clearFileSearchCache);
    run(options.resetFileTransfers);
    run(options.resetSocket);
    run(options.resetStorage);
    run(options.clearCredentials);

    if (errors.length === 1) throw errors[0];
    if (errors.length > 1) throw new AggregateError(errors, 'Account cleanup failed');
}
