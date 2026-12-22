import type { ApiUpdate, ApiUpdateContainer } from './apiTypes';
import type { Machine } from './storageTypes';
import { handleNewMachineRealtime, type NewMachineRealtimeHandlerParams } from './newMachineRealtimeHandler';
import { handleUpdateMachineRealtime, type UpdateMachineRealtimeHandlerParams } from './updateMachineRealtimeHandler';
import { handleDeleteMachineRealtime, type DeleteMachineRealtimeHandlerParams } from './deleteMachineRealtimeHandler';

type NewMachineUpdate = Extract<ApiUpdate, { t: 'new-machine' }>;
type UpdateMachineUpdate = Extract<ApiUpdate, { t: 'update-machine' }>;

export type MachineRealtimeDispatchContext = {
    getMachine: (machineId: string) => Machine | undefined;
    decryptDataEncryptionKey: NewMachineRealtimeHandlerParams['decryptDataEncryptionKey'];
    storeDataKey: NewMachineRealtimeHandlerParams['storeDataKey'];
    initializeMachines: NewMachineRealtimeHandlerParams['initializeMachines'];
    getMachineEncryption: (machineId: string) => UpdateMachineRealtimeHandlerParams['encryption'];
    assertCurrent: NewMachineRealtimeHandlerParams['assertCurrent'];
    invalidateMachines: NewMachineRealtimeHandlerParams['invalidateMachines'];
    applyMachine: NewMachineRealtimeHandlerParams['applyMachine'];
    hasMachine: (machineId: string) => boolean;
    deleteMachine: DeleteMachineRealtimeHandlerParams['deleteMachine'];
    removeMachineEncryption: DeleteMachineRealtimeHandlerParams['removeMachineEncryption'];
    deleteDataKey: DeleteMachineRealtimeHandlerParams['deleteDataKey'];
    log: DeleteMachineRealtimeHandlerParams['log'];
    logError: NewMachineRealtimeHandlerParams['logError'];
    handleNewMachine?: typeof handleNewMachineRealtime;
    handleUpdateMachine?: typeof handleUpdateMachineRealtime;
    handleDeleteMachine?: typeof handleDeleteMachineRealtime;
};

/** Route machine envelopes while leaving decryption and recovery to handlers. */
export async function dispatchMachineRealtimeUpdate(
    envelope: ApiUpdateContainer,
    params: MachineRealtimeDispatchContext,
): Promise<boolean> {
    const body = envelope.body;

    const commit = (machine: Machine) => {
        params.assertCurrent();
        const current = params.getMachine(machine.id);
        if (!current) {
            if (body.t === 'new-machine') params.applyMachine(machine);
            return;
        }
        // Activity and encrypted fields advance independently while decryption is running.
        const next = {
            ...machine,
            seq: Math.max(current.seq, machine.seq),
            updatedAt: Math.max(current.updatedAt, machine.updatedAt),
        };
        if (current.activeAt > machine.activeAt || (body.t === 'update-machine' && body.active === undefined)) {
            next.activeAt = current.activeAt;
            next.active = current.active;
        }
        if (
            current.metadataVersion > machine.metadataVersion ||
            (current.metadataVersion === machine.metadataVersion && current.metadata)
        ) {
            next.metadataVersion = current.metadataVersion;
            next.metadata = current.metadata;
        }
        if (
            current.daemonStateVersion > machine.daemonStateVersion ||
            (current.daemonStateVersion === machine.daemonStateVersion && current.daemonState)
        ) {
            next.daemonStateVersion = current.daemonStateVersion;
            next.daemonState = current.daemonState;
        }
        params.applyMachine(next);
    };

    if (body.t === 'new-machine') {
        const handler = params.handleNewMachine ?? handleNewMachineRealtime;
        await handler({
            existing: params.getMachine(body.machineId),
            update: body as NewMachineUpdate,
            decryptDataEncryptionKey: params.decryptDataEncryptionKey,
            storeDataKey: params.storeDataKey,
            initializeMachines: params.initializeMachines,
            getMachineEncryption: () => params.getMachineEncryption(body.machineId),
            assertCurrent: params.assertCurrent,
            invalidateMachines: params.invalidateMachines,
            applyMachine: commit,
            logError: params.logError,
        });
        return true;
    }

    if (body.t === 'update-machine') {
        const machineId = body.machineId;
        const handler = params.handleUpdateMachine ?? handleUpdateMachineRealtime;
        await handler({
            machineId,
            existing: params.getMachine(machineId),
            update: body as UpdateMachineUpdate,
            seq: envelope.seq,
            createdAt: envelope.createdAt,
            encryption: params.getMachineEncryption(machineId),
            assertCurrent: params.assertCurrent,
            invalidateMachines: params.invalidateMachines,
            applyMachine: commit,
            logError: params.logError,
        });
        return true;
    }

    if (body.t === 'delete-machine') {
        const handler = params.handleDeleteMachine ?? handleDeleteMachineRealtime;
        handler({
            machineId: body.machineId,
            hasMachine: params.hasMachine(body.machineId),
            deleteMachine: params.deleteMachine,
            removeMachineEncryption: params.removeMachineEncryption,
            deleteDataKey: params.deleteDataKey,
            log: params.log,
        });
        return true;
    }

    return false;
}
