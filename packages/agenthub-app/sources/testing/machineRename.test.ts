import React from 'react';
import { expect, it, vi } from 'vitest';
import { installNativeHost, routeParams } from './nativeHost';

it('locks Android rename from the first tap and reports success once without another dialog', async () => {
    installNativeHost();
    const native = await import('react-native');
    const show = vi.fn();
    vi.doMock('react-native', () => ({ ...native, ToastAndroid: { show, SHORT: 0 } }));
    routeParams.id = 'mac';
    const { act, create } = require('react-test-renderer');
    const { default: Screen } = await import('@/app/(app)/machine/[id]');
    const { storage } = await import('@/sync/storage');
    const { sync } = await import('@/sync/sync');
    const { Modal } = await import('@/modal');
    const ops = await import('@/sync/ops');
    const { t } = await import('@/text');
    vi.spyOn(sync, 'getAccountGeneration').mockReturnValue(2);
    const update = vi.spyOn(ops, 'machineUpdateMetadata').mockResolvedValue({ version: 2, metadata: 'encrypted' });
    const alert = vi.spyOn(Modal, 'alert');
    let submit!: (value: string | null) => void;
    const prompt = vi.spyOn(Modal, 'prompt').mockReturnValueOnce(
        new Promise((resolve) => {
            submit = resolve;
        }),
    );
    storage.setState({ machines: { mac: { id: 'mac', metadata: { host: 'Mac' }, metadataVersion: 1 } as any } });
    let view: ReturnType<typeof create>;
    try {
        await act(async () => {
            view = create(React.createElement(Screen));
        });
        const rename = () => view.root.findByType('Screen').props.options.headerRight().props;
        const press = rename().onPress;
        await act(async () => {
            press();
            press();
        });
        expect(prompt).toHaveBeenCalledTimes(1);
        expect(rename().disabled).toBe(true);
        await act(async () => submit(' Laptop '));
        expect(update).toHaveBeenCalledTimes(1);
        expect(update).toHaveBeenCalledWith('mac', { host: 'Mac', displayName: 'Laptop' }, 1);
        expect(show).toHaveBeenCalledWith(t('machine.renameSuccess'), 0);
        expect(show).toHaveBeenCalledTimes(1);
        expect(alert).not.toHaveBeenCalled();
        expect(rename().disabled).toBe(false);
        prompt.mockResolvedValueOnce(null);
        await act(async () => rename().onPress());
        expect(update).toHaveBeenCalledTimes(1);
        expect(rename().disabled).toBe(false);
        prompt.mockResolvedValueOnce('New name');
        update.mockRejectedValueOnce(new Error('Offline'));
        vi.spyOn(sync, 'refreshMachines').mockRejectedValueOnce(new Error('Still offline'));
        await act(async () => rename().onPress());
        expect(alert).toHaveBeenCalledTimes(1);
        expect(alert).toHaveBeenCalledWith(t('common.error'), 'Offline');
        expect(rename().disabled).toBe(false);
        prompt.mockImplementationOnce(async () => {
            vi.mocked(sync.getAccountGeneration).mockReturnValue(3);
            return 'Wrong account';
        });
        await act(async () => rename().onPress());
        expect(update).toHaveBeenCalledTimes(2);
        expect(show).toHaveBeenCalledTimes(1);
    } finally {
        await act(async () => view?.unmount());
        delete routeParams.id;
        vi.restoreAllMocks();
    }
}, 20000);
