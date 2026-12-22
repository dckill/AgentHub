import type { Machine } from './storageTypes';

type MachineSnapshotInput = {
    rawMachineIds: string[];
    decryptedMachines: Machine[];
    failedMachineIds: string[];
    existingMachines: Record<string, Machine>;
    existingMachineIdsAtStart?: string[];
};

function mergeWithNewerLocalPresence(existing: Machine | undefined, incoming: Machine): Machine {
    if (!existing) return incoming;
    // Do not erase a previously readable field on a transient decryption miss.
    if (!incoming.metadata && existing.metadata && existing.metadataVersion === incoming.metadataVersion) {
        incoming = { ...incoming, metadata: existing.metadata };
    }
    if (!incoming.daemonState && existing.daemonState && existing.daemonStateVersion === incoming.daemonStateVersion) {
        incoming = { ...incoming, daemonState: existing.daemonState };
    }
    if (existing.activeAt <= incoming.activeAt) return incoming;
    return {
        ...incoming,
        seq: Math.max(existing.seq, incoming.seq),
        updatedAt: Math.max(existing.updatedAt, incoming.updatedAt),
        active: existing.active,
        activeAt: existing.activeAt,
    };
}

export function reconcileMachineSnapshot(input: MachineSnapshotInput): Machine[] {
    if (input.rawMachineIds.length === 0 && Object.keys(input.existingMachines).length > 0) {
        return Object.values(input.existingMachines);
    }

    const decryptedById = new Map(input.decryptedMachines.map((machine) => [machine.id, machine]));
    const failedIds = new Set(input.failedMachineIds);
    const reconciled: Machine[] = [];
    const idsAtStart = new Set(input.existingMachineIdsAtStart ?? Object.keys(input.existingMachines));
    const rawIds = new Set(input.rawMachineIds);
    for (const machineId of rawIds) {
        if (idsAtStart.has(machineId) && !input.existingMachines[machineId]) continue;
        const existing = input.existingMachines[machineId];
        if (failedIds.has(machineId) && existing) {
            reconciled.push(existing);
            continue;
        }
        const decrypted = decryptedById.get(machineId);
        if (decrypted) reconciled.push(mergeWithNewerLocalPresence(existing, decrypted));
        else if (existing) reconciled.push(existing);
    }

    for (const existing of Object.values(input.existingMachines)) {
        if ((failedIds.size > 0 || !idsAtStart.has(existing.id)) && !rawIds.has(existing.id)) reconciled.push(existing);
    }
    return reconciled;
}
