import React from 'react';
import { it, expect, vi } from 'vitest';
import { installNativeHost } from './nativeHost';

it('separates check from confirmed upgrade, including a changed target, rapid taps and stale accounts', async () => {
    installNativeHost();
    const { create, act } = require('react-test-renderer');
    const { MachineCliUpdateSection } = await import('@/components/MachineCliUpdateSection');
    const { sync } = await import('@/sync/sync');
    const { Modal } = await import('@/modal');
    const ops = await import('@/sync/ops');
    const { t } = await import('@/text');
    const generation = vi.spyOn(sync, 'getAccountGeneration').mockReturnValue(2);
    const available = {
        phase: 'available' as const,
        currentVersion: '1.0.1',
        latestVersion: '1.0.2',
        updateAvailable: true,
        canUpdate: true,
    };
    const fresh = { ...available, latestVersion: '1.0.3', checkedAt: 12 };
    const check = vi.spyOn(ops, 'machineCheckCliUpdate').mockResolvedValue(fresh);
    const update = vi.spyOn(ops, 'machineUpdateCli').mockResolvedValue({ accepted: true, status: fresh });
    const confirm = vi.spyOn(Modal, 'confirm').mockResolvedValueOnce(false).mockResolvedValue(true);
    const machine = { id: 'one', active: true, daemonStateVersion: 1, daemonState: { cliUpdate: available } };
    let view: ReturnType<typeof create>;
    const render = () => React.createElement(MachineCliUpdateSection, { machine: machine as any });
    const buttons = () => view.root.findAllByType('Pressable');
    try {
        await act(async () => {
            view = create(render());
        });
        expect(buttons()).toHaveLength(2);
        expect(buttons()[0].findByType('Text').props.children).toBe(t('settings.checkForUpdates'));
        await act(async () => {
            const press = buttons()[0].props.onPress;
            await Promise.all([press(), press()]);
        });
        expect(check).toHaveBeenCalledTimes(1);
        expect(confirm).not.toHaveBeenCalled();
        expect(update).not.toHaveBeenCalled();
        expect(JSON.stringify(view.toJSON())).toContain('1.0.3');
        await act(async () => buttons()[1].props.onPress());
        expect(confirm.mock.calls[0][1]).toContain('1.0.1 → 1.0.3');
        expect(update).not.toHaveBeenCalled();
        await act(async () => {
            const press = buttons()[1].props.onPress;
            await Promise.all([press(), press()]);
        });
        expect(update).toHaveBeenCalledExactlyOnceWith('one', '1.0.3');
        expect(buttons()).toHaveLength(1);
        expect(buttons()[0].props.disabled).toBe(true);
        machine.daemonStateVersion++;
        await act(async () => view.update(render()));
        confirm.mockImplementationOnce(async () => {
            generation.mockReturnValue(3);
            return true;
        });
        await act(async () => buttons()[1].props.onPress());
        expect(update).toHaveBeenCalledTimes(1);
        await act(async () => {
            machine.active = false;
            view.update(render());
        });
        expect(buttons()[0].props.disabled).toBe(true);
        expect(buttons()).toHaveLength(1);
    } finally {
        await act(async () => view?.unmount());
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
    }
});
