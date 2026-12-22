import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('./deviceIdentity', () => ({ getOrCreateDeviceId: () => 'device-a' }));

import { sessionControlStore } from './sessionControlStore';

describe('session control store', () => {
  beforeEach(() => sessionControlStore.getState().clear());

  it('derives controller, observer, and unclaimed modes', () => {
    sessionControlStore.getState().apply({ sessionId: 's1', activeDeviceId: null, activeDeviceAt: null, controlEpoch: 0 });
    expect(sessionControlStore.getState().get('s1').mode).toBe('unclaimed');

    sessionControlStore.getState().apply({ sessionId: 's1', activeDeviceId: 'device-a', activeDeviceAt: 1, controlEpoch: 1 });
    expect(sessionControlStore.getState().get('s1').mode).toBe('controller');

    sessionControlStore.getState().apply({ sessionId: 's1', activeDeviceId: 'device-b', activeDeviceAt: 2, controlEpoch: 2 });
    expect(sessionControlStore.getState().get('s1').mode).toBe('observer');
  });

  it('starts unknown until the server reports session control', () => {
    expect(sessionControlStore.getState().get('missing').mode).toBe('unknown');
  });

  it('ignores older snapshots and fails closed on conflicting same-epoch ownership', () => {
    const apply = sessionControlStore.getState().apply;
    apply({ sessionId: 's1', activeDeviceId: 'device-b', activeDeviceAt: 2, controlEpoch: 2 });
    apply({ sessionId: 's1', activeDeviceId: 'device-a', activeDeviceAt: 1, controlEpoch: 1 });
    expect(sessionControlStore.getState().get('s1').mode).toBe('observer');
    apply({ sessionId: 's1', activeDeviceId: 'device-a', activeDeviceAt: 2, controlEpoch: 2 });
    expect(sessionControlStore.getState().get('s1').mode).toBe('unknown');
    apply({ sessionId: 's1', activeDeviceId: 'device-b', activeDeviceAt: 2, controlEpoch: 2 });
    expect(sessionControlStore.getState().get('s1').mode).toBe('unknown');
    apply({ sessionId: 's1', activeDeviceId: 'device-a', activeDeviceAt: 3, controlEpoch: 3 });
    expect(sessionControlStore.getState().get('s1').mode).toBe('controller');
  });

});
