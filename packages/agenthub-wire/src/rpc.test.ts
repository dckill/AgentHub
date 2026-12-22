import { describe, expect, expectTypeOf, it } from 'vitest';
import type { RpcRequestFor, RpcResponseFor } from './rpc';
import {
  createRpcRequestEnvelope,
  createRpcResponseEnvelope,
  getRpcRoute,
  getRpcMethodSchema,
  isLegacyRpcReadCompatibleMethod,
  isSessionControlRpcMethod,
  legacyRpcReadCompatibleMethodNames,
  parseRpcFailure,
  parseRpcRequest,
  parseRpcRequestEnvelope,
  parseRpcRequestEnvelopeWire,
  parseRpcResponse,
  parseRpcResponseEnvelope,
  parseRpcResponseEnvelopeWire,
  RPC_ENVELOPE_VERSION,
  rpcMethodNames,
  serializeRpcRequestEnvelope,
  serializeRpcResponseEnvelope,
} from './rpc';

describe('authenticated RPC envelope', () => {
  it('serializes requests as a tuple rejected by every legacy built-in object schema', () => {
    const tuple = serializeRpcRequestEnvelope({
      scope: 'session-1',
      method: 'readFile',
      requestId: '00000000-0000-4000-8000-000000000001',
      issuedAt: 1_000,
      expiresAt: 91_000,
      payload: { path: '/repo/file.ts' },
    });

    expect(tuple).toEqual(['agenthub-rpc', RPC_ENVELOPE_VERSION, expect.objectContaining({
      kind: 'request',
      method: 'readFile',
    })]);
    expect(parseRpcRequestEnvelopeWire(tuple, { now: 5_000 })).toMatchObject({
      scope: 'session-1',
      method: 'readFile',
    });
    for (const method of rpcMethodNames) {
      expect(() => parseRpcRequest(method, tuple), method).toThrow();
    }
  });

  it('uses a protocol-specific route that cannot collide with a legacy method room', () => {
    expect(getRpcRoute('session-1', 'deleteFile')).toBe('session-1:rpc-v2:deleteFile');
  });

  it('keeps the shared session-control method predicate exact', () => { for (const method of ['abort', 'permission', 'permission-mode', 'switch', 'goal-action', 'killSession', 'bash', 'exec', 'writeFile', 'deleteFile', 'createDirectory']) { expect(isSessionControlRpcMethod(method), method).toBe(true); } for (const method of ['readFile', 'listDirectory', 'getDirectoryTree', 'ripgrep', 'update-cli', 'extension-method']) { expect(isSessionControlRpcMethod(method), method).toBe(false); } }); it('keeps legacy compatibility limited to direct read-only handlers', () => {
    expect(legacyRpcReadCompatibleMethodNames).toEqual([
      'readFile',
      'listDirectory',
      'getDirectoryTree',
      'get-system-metrics',
    ]);
    for (const method of ['writeFile', 'deleteFile', 'exec', 'ripgrep', 'abort', 'update-cli', 'codex-list-models']) {
      expect(isLegacyRpcReadCompatibleMethod(method), method).toBe(false);
    }
  });

  it('binds request payloads to a version, kind, scope, method, request id, and validity window', () => {
    const envelope = createRpcRequestEnvelope({
      scope: 'session-1',
      method: 'readFile',
      requestId: '00000000-0000-4000-8000-000000000001',
      issuedAt: 1_000,
      expiresAt: 91_000,
      payload: { path: '/repo/file.ts' },
    });

    expect(envelope).toEqual({
      version: RPC_ENVELOPE_VERSION,
      kind: 'request',
      scope: 'session-1',
      method: 'readFile',
      requestId: '00000000-0000-4000-8000-000000000001',
      issuedAt: 1_000,
      expiresAt: 91_000,
      payload: { path: '/repo/file.ts' },
    });
    expect(parseRpcRequestEnvelope(envelope, { now: 5_000 })).toEqual(envelope);
  });

  it('rejects expired, excessively long-lived, future-issued, and response-shaped requests', () => {
    const base = {
      version: RPC_ENVELOPE_VERSION,
      kind: 'request' as const,
      scope: 'machine-1',
      method: 'deleteFile',
      requestId: '00000000-0000-4000-8000-000000000002',
      issuedAt: 1_000,
      expiresAt: 91_000,
      payload: { path: '/repo/file.ts' },
    };

    expect(() => parseRpcRequestEnvelope(base, { now: 91_001 })).toThrow(/expired/i);
    expect(() => parseRpcRequestEnvelope({ ...base, expiresAt: 300_000 }, { now: 2_000 })).toThrow(/validity/i);
    expect(() => parseRpcRequestEnvelope({ ...base, issuedAt: 100_000, expiresAt: 110_000 }, { now: 2_000 })).toThrow(/future/i);
    expect(() => parseRpcRequestEnvelope({ ...base, kind: 'response' }, { now: 2_000 })).toThrow();
  });

  it('binds responses to the originating request metadata', () => {
    const response = createRpcResponseEnvelope({
      scope: 'session-1',
      method: 'readFile',
      requestId: '00000000-0000-4000-8000-000000000003',
      issuedAt: 2_000,
      expiresAt: 32_000,
      payload: { success: true, content: 'YQ==' },
    });

    expect(parseRpcResponseEnvelope(response, {
      now: 3_000,
      expectedScope: 'session-1',
      expectedMethod: 'readFile',
      expectedRequestId: '00000000-0000-4000-8000-000000000003',
    })).toEqual(response);
    expect(() => parseRpcResponseEnvelope(response, {
      now: 3_000,
      expectedScope: 'session-1',
      expectedMethod: 'deleteFile',
      expectedRequestId: '00000000-0000-4000-8000-000000000003',
    })).toThrow(/method/i);
    expect(() => parseRpcResponseEnvelope(response, {
      now: 3_000,
      expectedScope: 'session-1',
      expectedMethod: 'readFile',
      expectedRequestId: '00000000-0000-4000-8000-000000000099',
    })).toThrow(/requestId/i);
  });

  it('serializes and validates response tuples with the same request binding', () => {
    const tuple = serializeRpcResponseEnvelope({
      scope: 'session-1',
      method: 'readFile',
      requestId: '00000000-0000-4000-8000-000000000003',
      issuedAt: 2_000,
      expiresAt: 92_000,
      payload: { success: true },
    });
    expect(parseRpcResponseEnvelopeWire(tuple, {
      now: 3_000,
      expectedScope: 'session-1',
      expectedMethod: 'readFile',
      expectedRequestId: '00000000-0000-4000-8000-000000000003',
    }).payload).toEqual({ success: true });
  });

  it('accepts 29 seconds of positive clock skew and rejects 31 seconds', () => {
    const base = {
      scope: 'machine-1',
      method: 'readFile',
      requestId: '00000000-0000-4000-8000-000000000004',
      payload: { path: '/repo/file.ts' },
    };
    expect(() => parseRpcRequestEnvelopeWire(serializeRpcRequestEnvelope({
      ...base,
      issuedAt: 129_000,
      expiresAt: 219_000,
    }), { now: 100_000 })).not.toThrow();
    expect(() => parseRpcRequestEnvelopeWire(serializeRpcRequestEnvelope({
      ...base,
      issuedAt: 131_000,
      expiresAt: 221_000,
    }), { now: 100_000 })).toThrow(/future/i);
  });
});

describe('RPC method registry', () => {
  it('validates registered request payloads', () => {
    expect(parseRpcRequest('readFile', { path: '/repo/file.ts', offset: 0, length: 32 }))
      .toEqual({ path: '/repo/file.ts', offset: 0, length: 32 });
    expect(() => parseRpcRequest('readFile', { path: 42 })).toThrow();
  });

  it('defines a structured non-shell process execution contract', () => {
    expect(getRpcMethodSchema('exec')).toBeDefined();
    expect(parseRpcRequest('exec', {
      executable: 'git',
      args: ['diff', '--', "src/$(touch PWNED).ts"],
      cwd: '/repo',
      timeout: 5_000,
    })).toEqual({
      executable: 'git',
      args: ['diff', '--', "src/$(touch PWNED).ts"],
      cwd: '/repo',
      timeout: 5_000,
    });
    expect(() => parseRpcRequest('exec', { executable: 'git', args: 'status' })).toThrow();
  });

  it('validates registered response payloads', () => {
    expect(parseRpcResponse('readFile', { success: true, content: 'YQ==', bytesRead: 1 }))
      .toEqual({ success: true, content: 'YQ==', bytesRead: 1 });
    expect(() => parseRpcResponse('readFile', { success: 'yes' })).toThrow();
  });

  it('does not silently invent a schema for unknown extension methods', () => {
    expect(getRpcMethodSchema('plugin-specific-method')).toBeUndefined();
  });

  it('recognizes the encrypted RPC failure envelope without confusing business errors', () => {
    expect(parseRpcFailure({ __rpcError: { code: 'INVALID_REQUEST', message: 'bad input' } }))
      .toEqual({ __rpcError: { code: 'INVALID_REQUEST', message: 'bad input' } });
    expect(parseRpcFailure({ success: false, error: 'file not found' })).toBeUndefined();
  });

  it('validates control RPCs and their normalized void responses', () => {
    expect(getRpcMethodSchema('abort')).toBeDefined();
    expect(parseRpcRequest('abort', { reason: 'user cancelled' })).toEqual({ reason: 'user cancelled' });
    expect(parseRpcResponse('abort', null)).toBeNull();
    expect(() => parseRpcRequest('permission', { id: 42, approved: true })).toThrow();
    expect(() => parseRpcResponse('abort', { ok: true })).toThrow();
  });

  it('preserves the structured stop-session lifecycle state', () => {
    expect(parseRpcResponse('stop-session', {
      message: 'Session stop requested',
      state: 'timeout',
    })).toEqual({
      message: 'Session stop requested',
      state: 'timeout',
    });
    expect(() => parseRpcResponse('stop-session', {
      message: 'Session stop requested',
      state: 'unknown',
    })).toThrow();
  });

  it('validates CLI update status and control RPCs', () => {
    const status = {
      phase: 'available',
      currentVersion: '1.1.4',
      latestVersion: '1.2.0',
      updateAvailable: true,
      canUpdate: true,
      checkedAt: 123,
    };

    expect(parseRpcRequest('check-cli-update', {})).toEqual({});
    expect(parseRpcResponse('check-cli-update', status)).toEqual(status);
    expect(parseRpcRequest('update-cli', { version: '1.2.0' })).toEqual({ version: '1.2.0' });
    expect(parseRpcResponse('update-cli', { accepted: true, status })).toEqual({ accepted: true, status });
    expect(parseRpcRequest('rollback-cli', {})).toEqual({});
    expect(() => parseRpcRequest('update-cli', { version: 'latest' })).toThrow();
    expect(() => parseRpcResponse('check-cli-update', { ...status, phase: 'invented' })).toThrow();
  });

  it('validates machine system metrics snapshots', () => {
    const snapshot = {
      sampledAt: 1_725_000_000_000,
      system: {
        platform: 'linux',
        name: 'Ubuntu 24.04.1 LTS',
        release: '6.8.0-40-generic',
        architecture: 'x64',
        hostname: 'workstation',
        uptimeSeconds: 7_200,
      },
      cpu: { usagePercent: 37.4, logicalCores: 16, model: 'Example CPU' },
      memory: { totalBytes: 32_000, usedBytes: 20_000, availableBytes: 12_000, usagePercent: 62.5 },
      network: { receivedBytes: 8_000_000, sentBytes: 2_000_000 },
      disks: [{ name: '/dev/nvme0n1p2', mountPoint: '/', totalBytes: 100_000, usedBytes: 60_000, availableBytes: 40_000, usagePercent: 60 }],
    };

    expect(parseRpcRequest('get-system-metrics', {})).toEqual({});
    expect(parseRpcResponse('get-system-metrics', snapshot)).toEqual(snapshot);
    const { network: _network, ...legacySnapshot } = snapshot;
    expect(parseRpcResponse('get-system-metrics', legacySnapshot)).toMatchObject({
      network: { receivedBytes: 0, sentBytes: 0 },
    });
    expect(() => parseRpcResponse('get-system-metrics', { ...snapshot, cpu: { usagePercent: 140 } })).toThrow();
    expect(() => parseRpcResponse('get-system-metrics', { ...snapshot, network: { receivedBytes: -1, sentBytes: 0 } })).toThrow();
  });

  it('registers every built-in machine lifecycle and official-session RPC', () => {
    const methods = [
      'spawn-agenthub-session',
      'resume-agenthub-session',
      'claude-fork-session',
      'claude-list-rewind-points',
      'claude-duplicate-session',
      'codex-fork-thread',
      'codex-list-rewind-points',
      'codex-duplicate-thread',
      'codex-list-models',
      'codex-list-official-threads',
      'codex-list-official-thread-states',
      'codex-list-ignored-official-threads',
      'codex-ignore-official-thread',
      'codex-unignore-official-thread',
    ];

    for (const method of methods) {
      expect(getRpcMethodSchema(method), method).toBeDefined();
    }
    expect(() => parseRpcRequest('codex-list-official-thread-states', { threadIds: [3] })).toThrow();
    expect(() => parseRpcResponse('claude-list-rewind-points', { type: 'success', points: [{}] })).toThrow();
  });

  it('preserves Codex runtime model capabilities', () => {
    const response = parseRpcResponse('codex-list-models', {
      models: [{
        id: 'gpt-latest',
        model: 'gpt-latest',
        displayName: 'GPT Latest',
        description: 'Runtime catalog entry',
        hidden: false,
        isDefault: true,
        supportedReasoningEfforts: [
          { reasoningEffort: 'medium', description: 'Balanced' },
          { reasoningEffort: 'high', description: 'Deep' },
        ],
        defaultReasoningEffort: 'medium',
        serviceTiers: [{ id: 'fast', name: 'Fast', description: 'Faster responses' }],
      }],
      fetchedAt: 123,
      stale: false,
      cliVersion: '0.144.1',
    }) as RpcResponseFor<'codex-list-models'>;

    expect(response.models[0]).toMatchObject({
      model: 'gpt-latest',
      defaultReasoningEffort: 'medium',
      serviceTiers: [{ id: 'fast', name: 'Fast', description: 'Faster responses' }],
    });
    expect(() => parseRpcResponse('codex-list-models', {
      models: [{ model: 'missing-required-fields' }],
      fetchedAt: 123,
      stale: false,
    })).toThrow();
  });

  it('exposes compile-time request and response types from the registry', () => {
    expectTypeOf<RpcRequestFor<'readFile'>>().toMatchTypeOf<{ path: string }>();
    expectTypeOf<RpcResponseFor<'killSession'>>().toMatchTypeOf<{ success: boolean; message: string }>();
    expectTypeOf<RpcResponseFor<'abort'>>().toEqualTypeOf<null>();
  });
});
describe('file RPC resource limits', () => {
  it('rejects unsafe ranges and requests beyond the byte budget', () => {
    for (const params of [{ offset: Number.MAX_SAFE_INTEGER + 1 }, { maxSize: 2_097_153 }, { length: 2_097_153 }]) {
      expect(() => parseRpcRequest('readFile', { path: 'file', ...params })).toThrow();
    }
    expect(() => parseRpcRequest('readFile', { path: 'file', length: 2_097_152 })).not.toThrow();
  });

  it('bounds write payloads, hash formats and tree depths', () => {
    expect(() => parseRpcRequest('writeFile', { path: 'file', content: '', expectedHash: 'not-sha256' })).toThrow();
    expect(() => parseRpcRequest('writeFile', { path: 'file', content: 'a'.repeat(2_796_205) })).toThrow();
    expect(() => parseRpcRequest('getDirectoryTree', { path: '.', maxDepth: 33 })).toThrow();
  });

  it('bounds list-directory responses at the shared entry budget', () => {
    const entry = { name: 'file.ts', type: 'file' as const };
    expect(() => parseRpcResponse('listDirectory', {
      success: true,
      entries: Array.from({ length: 10_000 }, () => entry),
    })).not.toThrow();
    expect(() => parseRpcResponse('listDirectory', {
      success: true,
      entries: Array.from({ length: 10_001 }, () => entry),
    })).toThrow(/10000|10,000|many/i);
  });

  it('bounds directory-tree responses globally without recursively parsing hostile trees', () => {
    const node = (name: string, children?: unknown[]) => ({
      name,
      path: `/${name}`,
      type: 'directory' as const,
      ...(children === undefined ? {} : { children }),
    });
    const normalTree = node('root', [node('child', [node('leaf')])]);
    expect(() => parseRpcResponse('getDirectoryTree', { success: true, tree: normalTree })).not.toThrow();

    let atDepthLimit = node('depth-0');
    for (let depth = 1; depth <= 32; depth += 1) {
      atDepthLimit = node(`depth-${depth}`, [atDepthLimit]);
    }
    expect(() => parseRpcResponse('getDirectoryTree', { success: true, tree: atDepthLimit })).not.toThrow();

    let tooDeep = node('depth-0');
    for (let depth = 1; depth <= 33; depth += 1) {
      tooDeep = node(`depth-${depth}`, [tooDeep]);
    }
    expect(() => parseRpcResponse('getDirectoryTree', { success: true, tree: tooDeep })).toThrow(/depth/i);

    let thousandLevels = node('depth-0');
    for (let depth = 1; depth <= 1_000; depth += 1) {
      thousandLevels = node(`depth-${depth}`, [thousandLevels]);
    }
    expect(() => parseRpcResponse('getDirectoryTree', { success: true, tree: thousandLevels })).toThrow(/depth/i);

    const withinNodeBudget = node('root', Array.from({ length: 9_999 }, (_, index) => node(`child-${index}`)));
    expect(() => parseRpcResponse('getDirectoryTree', { success: true, tree: withinNodeBudget })).not.toThrow();
    const exceedsNodeBudget = node('root', Array.from({ length: 10_000 }, (_, index) => node(`child-${index}`)));
    expect(() => parseRpcResponse('getDirectoryTree', { success: true, tree: exceedsNodeBudget })).toThrow(/10000|10,000|many/i);

    const cyclic = node('cyclic');
    cyclic.children = [cyclic];
    expect(() => parseRpcResponse('getDirectoryTree', { success: true, tree: cyclic })).toThrow(/cycle/i);

    const hostile = node('hostile');
    Object.defineProperty(hostile, 'children', {
      get() {
        throw new Error('getter trap');
      },
    });
    expect(() => parseRpcResponse('getDirectoryTree', { success: true, tree: hostile })).toThrow(/invalid directory tree/i);
  });

  it('takes one bounded snapshot before parsing tree responses', () => {
    const node = (name: string, children?: unknown[]) => ({
      name,
      path: `/${name}`,
      type: 'directory' as const,
      ...(children === undefined ? {} : { children }),
    });
    let treeGetterCalls = 0;
    const treeGetterResponse = { success: true } as { success: boolean; tree?: unknown };
    Object.defineProperty(treeGetterResponse, 'tree', {
      enumerable: true,
      get() {
        treeGetterCalls += 1;
        return treeGetterCalls === 1
          ? node('shallow')
          : node('deep', [node('a', [node('b', [node('c')])])]);
      },
    });
    expect(() => parseRpcResponse('getDirectoryTree', treeGetterResponse)).toThrow(/invalid directory tree/i);
    expect(treeGetterCalls).toBe(1);

    let childrenGetterCalls = 0;
    const childrenGetterTree = node('root') as { name: string; path: string; type: 'directory'; children?: unknown };
    Object.defineProperty(childrenGetterTree, 'children', {
      enumerable: true,
      get() {
        childrenGetterCalls += 1;
        return childrenGetterCalls === 1
          ? []
          : [node('a', [node('b', [node('c')])])];
      },
    });
    expect(() => parseRpcResponse('getDirectoryTree', { success: true, tree: childrenGetterTree })).toThrow(/invalid directory tree/i);
    expect(childrenGetterCalls).toBe(1);
  });

  it('accepts a transparent Proxy after copying it into plain data', () => {
    const tree = {
      name: 'root',
      path: '/root',
      type: 'directory' as const,
      children: [{ name: 'child', path: '/root/child', type: 'file' as const }],
    };
    const response = new Proxy({ success: true, tree }, {});

    expect(parseRpcResponse('getDirectoryTree', response)).toEqual({ success: true, tree });
  });

  it('does not let Zod read a Proxy source after its directory-tree snapshot', () => {
    const tree = { name: 'root', path: '/root', type: 'directory' as const };
    const { proxy, revoke } = Proxy.revocable({ success: true, tree }, {
      getOwnPropertyDescriptor(target, key) {
        const descriptor = Reflect.getOwnPropertyDescriptor(target, key);
        if (key === 'tree') {
          revoke();
        }
        return descriptor;
      },
    });

    expect(parseRpcResponse('getDirectoryTree', proxy)).toEqual({ success: true, tree });
  });

  it('rejects inherited tree fields and hostile reflective traps', () => {
    const inheritedTree = Object.create({ tree: { name: 'root', path: '/root', type: 'directory' } });
    inheritedTree.success = true;
    expect(() => parseRpcResponse('getDirectoryTree', inheritedTree)).toThrow(/invalid directory tree/i);

    const inheritedNode = Object.create({ children: [] });
    Object.assign(inheritedNode, { name: 'root', path: '/root', type: 'directory' });
    expect(() => parseRpcResponse('getDirectoryTree', { success: true, tree: inheritedNode })).toThrow(/invalid directory tree/i);

    const descriptorTrap = new Proxy({ success: true, tree: { name: 'root', path: '/root', type: 'directory' } }, {
      ownKeys() {
        throw new Error('ownKeys trap');
      },
    });
    expect(() => parseRpcResponse('getDirectoryTree', descriptorTrap)).toThrow(/invalid directory tree/i);
  });
});

it('uses one authoritative provider set for spawn and rejects unknown providers', async () => {
  const { supportedAgentSchema } = await import('./rpc');
  expect(supportedAgentSchema.options).toEqual(['claude', 'codex']);
  for (const agent of supportedAgentSchema.options) {
    expect(parseRpcRequest('spawn-agenthub-session', { directory: '/repo', agent })).toMatchObject({ agent });
  }
  for (const agent of ['legacy-provider', '', null, 1]) {
    expect(() => parseRpcRequest('spawn-agenthub-session', { directory: '/repo', agent })).toThrow();
  }
});
