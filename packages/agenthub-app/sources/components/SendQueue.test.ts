import React from 'react';
import { expect, it, vi } from 'vitest';
import { SendQueue } from './SendQueue';
import { OutboxService } from '@/sync/outboxService';

const { act, create } = require('react-test-renderer');
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
const state = vi.hoisted(() => ({ generation: 1, confirm: vi.fn(), retry: vi.fn(), discard: vi.fn() }));
const box = new OutboxService();
vi.mock('react-native', () => ({ Pressable:'Button', ScrollView:'Scroll', Text:'Text', View:'View' }));
vi.mock('react-native-unistyles', () => ({ useUnistyles: () => ({theme:{colors:{}}}) }));
vi.mock('@/text', () => ({t:(key:string)=>key}));
vi.mock('@/modal', () => ({Modal:{confirm:state.confirm}}));
vi.mock('@/sync/sync', () => ({sync:{
    getAccountGeneration:()=>state.generation,
    subscribeOutbox:(fn:()=>void)=>box.subscribe(fn), outboxVersion:()=>box.version(),
    outboxStatus:(id:string)=>box.snapshot(id), retrySend:state.retry, discardSend:state.discard,
}}));

it('exposes all pending groups, blocks changes in flight and rechecks account after confirmation', async () => {
    let view: ReturnType<typeof create>;
    await act(async () => { view = create(React.createElement(SendQueue,{sessionId:'s'})); });
    expect(view.toJSON()).toBeNull();
    await act(async () => {
        for (const localId of ['1','2','3','4']) box.enqueue('s',{localId,content:'secret'});
        box.markError('s','blocked');
    });
    const buttons = () => view.root.findAllByType('Button');
    await act(async () => buttons()[0].props.onPress());
    expect(buttons()).toHaveLength(6);
    expect(JSON.stringify(view.toJSON())).not.toContain('secret');
    await act(async () => buttons()[1].props.onPress());
    expect(state.retry).toHaveBeenCalledWith('s');
    state.confirm.mockImplementationOnce(async () => { state.generation++; return true; });
    await act(async () => buttons()[5].props.onPress());
    expect(state.discard).not.toHaveBeenCalled();
    state.confirm.mockResolvedValueOnce(true);
    await act(async () => buttons()[5].props.onPress());
    expect(state.discard).toHaveBeenCalledWith('s','4');
    await act(async () => { box.startSend('s'); });
    expect(buttons()).toHaveLength(1);
    await act(async () => view.unmount());
});
