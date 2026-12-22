export type PushTarget = {
    id: string;
    token: string;
    deviceId: string | null;
    createdAt: number;
    updatedAt: number;
};

/** Keep legacy tokens (without deviceId) while excluding the active device. */
export function filterPushTargetsForActiveDevice(
    targets: PushTarget[],
    activeDeviceId: string | null | undefined,
    activeUiDeviceIds: ReadonlySet<string> = new Set(),
): PushTarget[] {
    const latest = new Map<string, PushTarget>();
    for (const target of targets) {
        if (!target.deviceId) continue;
        const previous = latest.get(target.deviceId);
        if (!previous || target.updatedAt > previous.updatedAt
            || (target.updatedAt === previous.updatedAt && target.id > previous.id)) {
            latest.set(target.deviceId, target);
        }
    }
    const exclude = activeDeviceId && activeUiDeviceIds.has(activeDeviceId) ? activeDeviceId : null;
    return targets.filter(target => !target.deviceId
        || (target.deviceId !== exclude && latest.get(target.deviceId) === target));
}
