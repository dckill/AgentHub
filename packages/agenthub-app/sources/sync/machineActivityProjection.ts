import type { Machine } from './storageTypes';

export interface MachineActivityUpdate {
    id: string;
    active: boolean;
    activeAt: number;
}

/** Apply volatile machine activity without touching encrypted or versioned fields. */
export function buildMachineActivityProjection(machine: Machine, update: MachineActivityUpdate): Machine {
    if (update.id !== machine.id || !Number.isFinite(update.activeAt) || update.activeAt < machine.activeAt)
        return machine;
    return {
        ...machine,
        active: update.active,
        activeAt: update.activeAt,
    };
}
