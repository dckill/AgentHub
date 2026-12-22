import { fileListingSchema, fileRpcEncoding } from './fileRpc';
import { NativeActionRequestSchema, NativeActionResponseSchema } from './nativeRuntime';
import { z } from 'zod';

export const supportedAgentSchema = z.enum(['claude', 'codex']);
export type SupportedAgent = z.infer<typeof supportedAgentSchema>;

export const RPC_ENVELOPE_VERSION = 2 as const;
export const RPC_DEFAULT_TTL_MS = 90_000;
export const RPC_MAX_VALIDITY_MS = 120_000;
export const RPC_CLOCK_SKEW_MS = 30_000;
// Launch may wait 8s for archive, 10s for metadata and 75s for a runner.
// The client also covers room lookup and transport. Request admission TTL
// remains independent: a late request may not start new work.
export const RPC_LAUNCH_ACK_MS = 100_000;
export const RPC_LAUNCH_CLIENT_MS = RPC_LAUNCH_ACK_MS + 20_000;
export function isRunnerLaunchRpc(method: string): boolean {
  return method === 'spawn-agenthub-session' || method === 'resume-agenthub-session' || method === 'desktop-session-claim';
}

export const RPC_WIRE_MARKER = 'agenthub-rpc' as const;
export const RPC_TRANSPORT_RESULT_UNKNOWN = 'agenthub-rpc:result-unknown' as const;

const rpcEnvelopeFields = {
  version: z.literal(RPC_ENVELOPE_VERSION),
  scope: z.string().min(1).max(512),
  method: z.string().min(1).max(256),
  requestId: z.string().uuid(),
  issuedAt: z.number().int().nonnegative(),
  expiresAt: z.number().int().positive(),
  payload: z.unknown(),
  control: z.object({
    epoch: z.number().int().nonnegative().safe(),
    deviceId: z.string().trim().min(1).max(256),
  }).strict().optional(),
} as const;

function validateRpcEnvelopeWindow(
  value: { issuedAt: number; expiresAt: number },
  context: z.RefinementCtx,
): void {
  if (value.expiresAt <= value.issuedAt) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['expiresAt'],
      message: 'RPC envelope expiresAt must be after issuedAt',
    });
  }
  if (value.expiresAt - value.issuedAt > RPC_MAX_VALIDITY_MS) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['expiresAt'],
      message: 'RPC envelope validity window exceeds the maximum',
    });
  }
}

export const RpcRequestEnvelopeSchema = z.object({
  ...rpcEnvelopeFields,
  kind: z.literal('request'),
}).strict().superRefine(validateRpcEnvelopeWindow);

export const RpcResponseEnvelopeSchema = z.object({
  ...rpcEnvelopeFields,
  kind: z.literal('response'),
}).strict().superRefine(validateRpcEnvelopeWindow);

export type RpcRequestEnvelope<T = unknown> = Omit<z.infer<typeof RpcRequestEnvelopeSchema>, 'payload'> & {
  payload: T;
};
export type RpcResponseEnvelope<T = unknown> = Omit<z.infer<typeof RpcResponseEnvelopeSchema>, 'payload'> & {
  payload: T;
};

export type RpcEnvelopeInput<T> = {
  scope: string;
  method: string;
  requestId: string;
  issuedAt: number;
  expiresAt: number;
  payload: T;
  control?: { epoch: number; deviceId: string };
};

export type RpcEnvelopeParseOptions = {
  now?: number;
  clockSkewMs?: number;
};

export type RpcResponseEnvelopeParseOptions = RpcEnvelopeParseOptions & {
  expectedScope?: string;
  expectedMethod?: string;
  expectedRequestId?: string;
};

function assertRpcEnvelopeFresh(
  envelope: { issuedAt: number; expiresAt: number },
  options: RpcEnvelopeParseOptions,
): void {
  const now = options.now ?? Date.now();
  const clockSkewMs = options.clockSkewMs ?? RPC_CLOCK_SKEW_MS;
  if (envelope.issuedAt > now + clockSkewMs) {
    throw new Error('RPC envelope was issued too far in the future');
  }
  if (envelope.expiresAt < now) {
    throw new Error('RPC envelope has expired');
  }
}

export function createRpcRequestEnvelope<T>(input: RpcEnvelopeInput<T>): RpcRequestEnvelope<T> {
  return RpcRequestEnvelopeSchema.parse({
    ...input,
    version: RPC_ENVELOPE_VERSION,
    kind: 'request',
  }) as RpcRequestEnvelope<T>;
}

export function createRpcResponseEnvelope<T>(input: RpcEnvelopeInput<T>): RpcResponseEnvelope<T> {
  return RpcResponseEnvelopeSchema.parse({
    ...input,
    version: RPC_ENVELOPE_VERSION,
    kind: 'response',
  }) as RpcResponseEnvelope<T>;
}

export type RpcRequestWireTuple<T = unknown> = [
  typeof RPC_WIRE_MARKER,
  typeof RPC_ENVELOPE_VERSION,
  RpcRequestEnvelope<T>,
];

export type RpcResponseWireTuple<T = unknown> = [
  typeof RPC_WIRE_MARKER,
  typeof RPC_ENVELOPE_VERSION,
  RpcResponseEnvelope<T>,
];

export const RpcRequestWireTupleSchema = z.tuple([
  z.literal(RPC_WIRE_MARKER),
  z.literal(RPC_ENVELOPE_VERSION),
  RpcRequestEnvelopeSchema,
]);

export const RpcResponseWireTupleSchema = z.tuple([
  z.literal(RPC_WIRE_MARKER),
  z.literal(RPC_ENVELOPE_VERSION),
  RpcResponseEnvelopeSchema,
]);

export function serializeRpcRequestEnvelope<T>(
  input: RpcEnvelopeInput<T> | RpcRequestEnvelope<T>,
): RpcRequestWireTuple<T> {
  return RpcRequestWireTupleSchema.parse([
    RPC_WIRE_MARKER,
    RPC_ENVELOPE_VERSION,
    createRpcRequestEnvelope(input),
  ]) as RpcRequestWireTuple<T>;
}

export function serializeRpcResponseEnvelope<T>(
  input: RpcEnvelopeInput<T> | RpcResponseEnvelope<T>,
): RpcResponseWireTuple<T> {
  return RpcResponseWireTupleSchema.parse([
    RPC_WIRE_MARKER,
    RPC_ENVELOPE_VERSION,
    createRpcResponseEnvelope(input),
  ]) as RpcResponseWireTuple<T>;
}

export function parseRpcRequestEnvelope<T = unknown>(
  value: unknown,
  options: RpcEnvelopeParseOptions = {},
): RpcRequestEnvelope<T> {
  const envelope = RpcRequestEnvelopeSchema.parse(value) as RpcRequestEnvelope<T>;
  assertRpcEnvelopeFresh(envelope, options);
  return envelope;
}

export function parseRpcResponseEnvelope<T = unknown>(
  value: unknown,
  options: RpcResponseEnvelopeParseOptions = {},
): RpcResponseEnvelope<T> {
  const envelope = RpcResponseEnvelopeSchema.parse(value) as RpcResponseEnvelope<T>;
  assertRpcEnvelopeFresh(envelope, options);
  if (options.expectedScope !== undefined && envelope.scope !== options.expectedScope) {
    throw new Error('RPC response scope does not match the request');
  }
  if (options.expectedMethod !== undefined && envelope.method !== options.expectedMethod) {
    throw new Error('RPC response method does not match the request');
  }
  if (options.expectedRequestId !== undefined && envelope.requestId !== options.expectedRequestId) {
    throw new Error('RPC response requestId does not match the request');
  }
  return envelope;
}

export function parseRpcRequestEnvelopeWire<T = unknown>(
  value: unknown,
  options: RpcEnvelopeParseOptions = {},
): RpcRequestEnvelope<T> {
  const tuple = RpcRequestWireTupleSchema.parse(value) as RpcRequestWireTuple<T>;
  return parseRpcRequestEnvelope(tuple[2], options);
}

export function parseRpcResponseEnvelopeWire<T = unknown>(
  value: unknown,
  options: RpcResponseEnvelopeParseOptions = {},
): RpcResponseEnvelope<T> {
  const tuple = RpcResponseWireTupleSchema.parse(value) as RpcResponseWireTuple<T>;
  return parseRpcResponseEnvelope(tuple[2], options);
}

export function getRpcRoute(scope: string, method: string): string {
  const validatedScope = z.string().min(1).max(512).parse(scope);
  const validatedMethod = z.string().min(1).max(256).parse(method);
  return `${validatedScope}:rpc-v2:${validatedMethod}`;
}

export const RpcFailureSchema = z.object({
  __rpcError: z.object({
    code: z.enum([
      'INVALID_REQUEST',
      'INVALID_RESPONSE',
      'METHOD_NOT_FOUND',
      'INTERNAL_ERROR',
      'RESULT_UNKNOWN',
      'CONTROL_DENIED',
      'EXPIRED',
    ]),
    message: z.string(),
  }),
});

export type RpcFailure = z.infer<typeof RpcFailureSchema>;

export function createRpcFailure(code: RpcFailure['__rpcError']['code'], message: string): RpcFailure {
  return { __rpcError: { code, message } };
}

export function parseRpcFailure(value: unknown): RpcFailure | undefined {
  const result = RpcFailureSchema.safeParse(value);
  return result.success ? result.data : undefined;
}

const optionalError = z.object({
  success: z.boolean(),
  error: z.string().optional(),
});

const exactSemverSchema = z.string().regex(
  /^v?\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/,
  'Expected an exact semantic version',
);

export const CliUpdateStatusSchema = z.object({
  phase: z.enum(['idle', 'checking', 'up-to-date', 'available', 'updating', 'restarting', 'failed', 'unsupported']),
  currentVersion: exactSemverSchema,
  latestVersion: exactSemverSchema.optional(),
  targetVersion: exactSemverSchema.optional(),
  updateAvailable: z.boolean(),
  canUpdate: z.boolean(),
  checkedAt: z.number().optional(),
  startedAt: z.number().optional(),
  finishedAt: z.number().optional(),
  error: z.string().max(4_096).optional(),
  unsupportedReason: z.string().max(4_096).optional(),
});

export type CliUpdateStatus = z.infer<typeof CliUpdateStatusSchema>;

const cliUpdateRequestResultSchema = z.object({
  accepted: z.boolean(),
  status: CliUpdateStatusSchema,
  message: z.string().optional(),
});

const spawnSessionResultSchema = z.union([
  z.object({ type: z.literal('success'), sessionId: z.string() }),
  z.object({ type: z.literal('requestToApproveDirectoryCreation'), directory: z.string() }),
  z.object({ type: z.literal('error'), errorMessage: z.string() }),
]);

const claudeForkResultSchema = z.union([
  z.object({ type: z.literal('success'), newClaudeSessionId: z.string() }),
  z.object({ type: z.literal('error'), errorMessage: z.string() }),
]);

const codexForkResultSchema = z.union([
  z.object({ type: z.literal('success'), newCodexThreadId: z.string() }),
  z.object({ type: z.literal('error'), errorMessage: z.string() }),
]);

const rewindPointBaseSchema = z.object({ text: z.string(), timestamp: z.number() });
const claudeRewindPointSchema = rewindPointBaseSchema.extend({ uuid: z.string() });
const codexRewindPointSchema = rewindPointBaseSchema.extend({ itemId: z.string() });
const desktopIdentity = z.object({
  provider: z.enum(['codex', 'claude']),
  id: z.string().min(1).max(256),
  cwd: z.string().min(1).max(8192),
});

const officialThreadSchema = z.object({
  desktopPreview: z.literal(1).optional(),
  id: z.string(),
  machineId: z.string(),
  cwd: z.string(),
  title: z.string(),
  updatedAt: z.number(),
  createdAt: z.number().optional(),
  archived: z.boolean(),
  nativeMatch: z.boolean().optional(),
  nativeParent: z.string().optional(),
  nativeSource: z.string().optional(),
  gitBranch: z.string().nullable().optional(),
  preview: z.string().optional(),
  provider: z.enum(['codex', 'claude']).optional(),
});

export const RpcCodexModelSchema = z.object({
  id: z.string(),
  model: z.string(),
  displayName: z.string(),
  description: z.string(),
  hidden: z.boolean(),
  isDefault: z.boolean(),
  supportedReasoningEfforts: z.array(z.object({
    reasoningEffort: z.string(),
    description: z.string(),
  })),
  defaultReasoningEffort: z.string(),
  serviceTiers: z.array(z.object({
    id: z.string(),
    name: z.string(),
    description: z.string(),
  })).optional(),
});

export const RpcDirectoryEntrySchema = z.object({
  name: z.string(),
  type: z.enum(['file', 'directory', 'other']),
  size: z.number().optional(),
  modified: z.number().optional(),
});

export const RpcTreeNodeSchema: z.ZodType<{
  name: string;
  path: string;
  type: 'file' | 'directory';
  size?: number;
  modified?: number;
  children?: Array<z.infer<typeof RpcTreeNodeSchema>>;
}> = z.lazy(() => z.object({
  name: z.string(),
  path: z.string(),
  type: z.enum(['file', 'directory']),
  size: z.number().optional(),
  modified: z.number().optional(),
  children: z.array(RpcTreeNodeSchema).optional(),
}));

const MAX_DIRECTORY_RESPONSE_ENTRIES = 10_000;
const MAX_DIRECTORY_TREE_DEPTH = 32;

type DirectoryTreeSnapshot = Record<string, unknown>;

function invalidDirectoryTreeResponse(): never {
  throw new Error('Invalid directory tree response');
}

function getPlainObjectDescriptors(
  value: object,
  knownFields: readonly string[],
): Record<string, PropertyDescriptor> {
  try {
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
      return invalidDirectoryTreeResponse();
    }
    if (prototype !== null && knownFields.some((key) => Object.prototype.hasOwnProperty.call(prototype, key))) {
      return invalidDirectoryTreeResponse();
    }
    return Object.getOwnPropertyDescriptors(value);
  } catch {
    return invalidDirectoryTreeResponse();
  }
}

function getPlainArrayDescriptors(value: unknown): Record<string, PropertyDescriptor> {
  if (!Array.isArray(value)) {
    return invalidDirectoryTreeResponse();
  }
  try {
    if (Object.getPrototypeOf(value) !== Array.prototype) {
      return invalidDirectoryTreeResponse();
    }
    return Object.getOwnPropertyDescriptors(value);
  } catch {
    return invalidDirectoryTreeResponse();
  }
}

function readSnapshotProperty(
  source: object,
  descriptors: Record<string, PropertyDescriptor>,
  key: string,
): { present: boolean; value: unknown } {
  const descriptor = descriptors[key];
  if (descriptor === undefined) {
    return { present: false, value: undefined };
  }
  if ('value' in descriptor) {
    return { present: true, value: descriptor.value };
  }
  // Invoke an accessor at most once solely to preserve the old wire read
  // semantics for observability, then reject it before it can affect parsing.
  try {
    Reflect.get(source, key);
  } catch {
    // The accessor is invalid whether it throws or not.
  }
  return invalidDirectoryTreeResponse();
}

/**
 * Converts an untrusted directory-tree response into bounded, plain data
 * before Zod parses it. The snapshot rejects accessors, non-plain prototypes,
 * cycles, and any reflective/read operation that throws. A transparent Proxy
 * cannot be identified portably in cross-runtime JavaScript, so it is accepted
 * only when its observed plain-data snapshot is safe; Zod never receives it.
 */
function snapshotDirectoryTreeResponse(value: unknown): unknown {
  if (value === null || typeof value !== 'object') {
    return value;
  }

  const responseDescriptors = getPlainObjectDescriptors(value, ['success', 'error', 'tree']);
  const response: DirectoryTreeSnapshot = {};
  for (const key of ['success', 'error', 'tree']) {
    const property = readSnapshotProperty(value, responseDescriptors, key);
    if (property.present) {
      response[key] = property.value;
    }
  }
  if (response.tree === undefined) {
    return response;
  }
  if (response.tree === null || typeof response.tree !== 'object') {
    return response;
  }

  const visited = new WeakSet<object>();
  const pending: Array<{ source: object; target: DirectoryTreeSnapshot; depth: number }> = [];
  const root = response.tree as object;
  const rootSnapshot: DirectoryTreeSnapshot = {};
  response.tree = rootSnapshot;
  pending.push({ source: root, target: rootSnapshot, depth: 0 });
  let nodeCount = 0;

  while (pending.length > 0) {
    const current = pending.pop();
    if (current === undefined) {
      break;
    }
    if (visited.has(current.source)) {
      throw new Error('Directory tree response contains a cycle');
    }
    visited.add(current.source);
    nodeCount += 1;
    if (nodeCount > MAX_DIRECTORY_RESPONSE_ENTRIES) {
      throw new Error(`Directory tree response exceeds ${MAX_DIRECTORY_RESPONSE_ENTRIES} nodes`);
    }
    if (current.depth > MAX_DIRECTORY_TREE_DEPTH) {
      throw new Error(`Directory tree response exceeds maximum depth ${MAX_DIRECTORY_TREE_DEPTH}`);
    }

    const nodeDescriptors = getPlainObjectDescriptors(current.source, ['name', 'path', 'type', 'size', 'modified', 'children']);
    for (const key of ['name', 'path', 'type', 'size', 'modified']) {
      const property = readSnapshotProperty(current.source, nodeDescriptors, key);
      if (property.present) {
        current.target[key] = property.value;
      }
    }
    const childrenProperty = readSnapshotProperty(current.source, nodeDescriptors, 'children');
    if (!childrenProperty.present) {
      continue;
    }
    const childrenDescriptors = getPlainArrayDescriptors(childrenProperty.value);
    const lengthProperty = childrenDescriptors.length;
    if (lengthProperty === undefined || !('value' in lengthProperty) || typeof lengthProperty.value !== 'number') {
      invalidDirectoryTreeResponse();
    }
    const childrenLength = lengthProperty.value;
    if (!Number.isSafeInteger(childrenLength) || childrenLength < 0
      || nodeCount + pending.length + childrenLength > MAX_DIRECTORY_RESPONSE_ENTRIES) {
      throw new Error(`Directory tree response exceeds ${MAX_DIRECTORY_RESPONSE_ENTRIES} nodes`);
    }
    const childrenSnapshot: DirectoryTreeSnapshot[] = new Array(childrenLength);
    current.target.children = childrenSnapshot;
    for (let index = childrenLength - 1; index >= 0; index -= 1) {
      const child = readSnapshotProperty(childrenProperty.value as object, childrenDescriptors, String(index));
      if (!child.present || child.value === null || typeof child.value !== 'object') {
        invalidDirectoryTreeResponse();
      }
      const childSnapshot: DirectoryTreeSnapshot = {};
      childrenSnapshot[index] = childSnapshot;
      pending.push({ source: child.value, target: childSnapshot, depth: current.depth + 1 });
    }
  }

  return response;
}

const commonRpcMethodSchemas = {
  'spawn-agenthub-session': {
    request: z.object({
      type: z.literal('spawn-in-directory').optional(),
      directory: z.string(),
      approvedNewDirectoryCreation: z.boolean().optional(),
      token: z.string().optional(),
      agent: supportedAgentSchema.optional(),
      permissionMode: z.string().optional(),
      model: z.string().optional(),
      environmentVariables: z.record(z.string(), z.string()).optional(),
      resumeClaudeSessionId: z.string().optional(),
      resumeCodexThreadId: z.string().optional(),
      officialMirrorClaudeSessionId: z.string().optional(),
      officialMirrorCodexThreadId: z.string().optional(),
      parentSessionId: z.string().optional(),
      forkedFromMessageId: z.string().optional(),
      isSideChat: z.boolean().optional(),
    }),
    response: spawnSessionResultSchema,
  },
  'resume-agenthub-session': {
    request: z.object({
      runnerEpoch: z.number().int().nonnegative().optional(),
      sessionId: z.string(),
      model: z.string().optional(),
      permissionMode: z.string().optional(),
    }),
    response: spawnSessionResultSchema,
  },
  'claude-fork-session': {
    request: z.object({ directory: z.string(), claudeSessionId: z.string() }),
    response: claudeForkResultSchema,
  },
  'claude-list-rewind-points': {
    request: z.object({ directory: z.string(), claudeSessionId: z.string() }),
    response: z.union([
      z.object({ type: z.literal('success'), points: z.array(claudeRewindPointSchema), comparison: z.object({ matched: z.number(), agents: z.number(), sampled: z.number() }).optional() }),
      z.object({ type: z.literal('error'), errorMessage: z.string() }),
    ]),
  },
  'claude-duplicate-session': {
    request: z.object({ directory: z.string(), claudeSessionId: z.string(), cutAfterUuid: z.string() }),
    response: claudeForkResultSchema,
  },
  'codex-fork-thread': {
    request: z.object({ directory: z.string(), codexThreadId: z.string() }),
    response: codexForkResultSchema,
  },
  'codex-list-rewind-points': {
    request: z.object({ directory: z.string().optional(), codexThreadId: z.string() }),
    response: z.union([
      z.object({ type: z.literal('success'), points: z.array(codexRewindPointSchema), supportsCompleteTurn: z.boolean().optional() }),
      z.object({ type: z.literal('error'), errorMessage: z.string() }),
    ]),
  },
  'codex-duplicate-thread': {
    request: z.object({ directory: z.string(), codexThreadId: z.string(), cutAfterItemId: z.string(), includeAnswer: z.boolean().optional(), operationId: z.string().uuid().optional() }),
    response: codexForkResultSchema,
  },
  'codex-list-models': {
    request: z.object({
      directory: z.string(),
      environmentVariables: z.record(z.string(), z.string()).optional(),
    }),
    response: z.object({
      models: z.array(RpcCodexModelSchema),
      fetchedAt: z.number(),
      stale: z.boolean(),
      cliVersion: z.string().optional(),
    }),
  },
  'desktop-session-preview': {
    request: desktopIdentity,
    response: z.object({
      revision: z.string().min(1).max(160),
      messages: z.array(z.object({ role: z.enum(['user', 'assistant']), text: z.string().max(4000) })).max(40),
      truncated: z.boolean(),
      busy: z.boolean(),
    }),
  },
  'desktop-session-claim': {
    request: desktopIdentity.extend({ revision: z.string().min(1).max(160) }),
    response: spawnSessionResultSchema,
  },
  'codex-list-official-threads': {
    request: z.object({
      cursor: z.string().min(1).max(128).optional(),
      paged: z.boolean().optional(),
      paths: z.array(z.string()).optional(),
      providers: z.array(z.enum(['codex', 'claude'])).optional(),
      limit: z.number().int().positive().optional(),
    }),
    response: z.object({
      type: z.literal('success'), threads: z.array(officialThreadSchema),
      nextCursor: z.string().optional(),
      failedProviders: z.array(z.enum(['codex', 'claude'])).optional(),
    }),
  },
  'codex-list-official-thread-states': {
    request: z.object({ threadIds: z.array(z.string()) }),
    response: z.object({
      type: z.literal('success'),
      threadStates: z.array(z.object({ id: z.string(), archived: z.boolean() })),
    }),
  },
  'codex-list-ignored-official-threads': {
    request: z.object({}),
    response: z.object({ type: z.literal('success'), threadIds: z.array(z.string()) }),
  },
  'codex-ignore-official-thread': {
    request: z.object({ threadId: z.string() }),
    response: z.object({ type: z.literal('success') }),
  },
  'codex-unignore-official-thread': {
    request: z.object({ threadId: z.string() }),
    response: z.object({ type: z.literal('success') }),
  },
  abort: {
    request: z.object({ reason: z.string().optional() }),
    response: z.null(),
  },
  permission: {
    request: z.object({
      id: z.string(),
      approved: z.boolean(),
      reason: z.string().optional(),
      mode: z.enum(['default', 'acceptEdits', 'bypassPermissions', 'plan']).optional(),
      allowTools: z.array(z.string()).optional(),
      updatedInput: z.record(z.string(), z.unknown()).optional(),
      decision: z.enum(['approved', 'approved_for_session', 'denied', 'abort']).optional(),
    }),
    response: z.null(),
  },
  'permission-mode': {
    request: z.object({ mode: z.string() }),
    response: z.object({ applied: z.boolean() }),
  },
  switch: {
    request: z.object({ to: z.enum(['remote', 'local']) }),
    response: z.union([z.boolean(), z.null()]),
  },
  'native-action': { request: NativeActionRequestSchema, response: NativeActionResponseSchema },
  'goal-action': {
    request: z.object({
      action: z.enum(['clear', 'stop', 'edit']),
      objective: z.string().optional(),
    }),
    response: z.object({ ok: z.literal(true) }),
  },
  killSession: {
    request: z.object({}),
    response: z.object({ success: z.boolean(), message: z.string() }),
  },
  'stop-session': {
    request: z.object({ sessionId: z.string() }),
    response: z.object({
      message: z.string(),
      state: z.enum(['stopping', 'exited', 'timeout', 'not-found']),
    }),
  },
  'stop-daemon': {
    request: z.object({}),
    response: z.object({ message: z.string() }),
  },
  'check-cli-update': {
    request: z.object({}),
    response: CliUpdateStatusSchema,
  },
  'update-cli': {
    request: z.object({ version: exactSemverSchema.optional() }),
    response: cliUpdateRequestResultSchema,
  },
  'rollback-cli': {
    request: z.object({}),
    response: cliUpdateRequestResultSchema,
  },
  'get-system-metrics': {
    request: z.object({}),
    response: z.object({
      sampledAt: z.number().int().nonnegative(),
      system: z.object({
        platform: z.string(),
        name: z.string(),
        release: z.string(),
        architecture: z.string(),
        hostname: z.string(),
        uptimeSeconds: z.number().nonnegative(),
      }),
      cpu: z.object({
        usagePercent: z.number().min(0).max(100),
        logicalCores: z.number().int().positive(),
        model: z.string().optional(),
      }),
      memory: z.object({
        totalBytes: z.number().nonnegative(),
        usedBytes: z.number().nonnegative(),
        availableBytes: z.number().nonnegative(),
        usagePercent: z.number().min(0).max(100),
      }),
      network: z.object({
        receivedBytes: z.number().nonnegative(),
        sentBytes: z.number().nonnegative(),
      }).default({ receivedBytes: 0, sentBytes: 0 }),
      disks: z.array(z.object({
        name: z.string(),
        mountPoint: z.string(),
        totalBytes: z.number().nonnegative(),
        usedBytes: z.number().nonnegative(),
        availableBytes: z.number().nonnegative(),
        usagePercent: z.number().min(0).max(100),
      })),
    }),
  },
  bash: {
    request: z.object({
      command: z.string(),
      cwd: z.string().optional(),
      timeout: z.number().int().positive().optional(),
    }),
    response: optionalError.extend({
      stdout: z.string().optional(),
      stderr: z.string().optional(),
      exitCode: z.number().int().optional(),
    }),
  },
  exec: {
    request: z.object({
      acceptEncoding: fileRpcEncoding.optional(),
      executable: z.string().min(1).max(4_096),
      args: z.array(z.string().max(65_536)).max(512),
      cwd: z.string().max(16_384).optional(),
      timeout: z.number().int().positive().max(300_000).optional(),
    }),
    response: optionalError.extend({
      stdout: z.string().optional(),
      stderr: z.string().optional(),
      exitCode: z.number().int().optional(),
    }),
  },
  difftastic: {
    request: z.object({ args: z.array(z.string()), cwd: z.string().optional() }),
    response: optionalError.extend({
      stdout: z.string().optional(),
      stderr: z.string().optional(),
      exitCode: z.number().int().optional(),
    }),
  },
  readFile: {
    request: z.object({
      acceptEncoding: fileRpcEncoding.optional(),
      path: z.string(),
      maxSize: z.number().int().nonnegative().max(2 * 1024 * 1024).optional(),
      offset: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
      length: z.number().int().positive().max(2 * 1024 * 1024).optional(),
    }),
    response: optionalError.extend({
      content: z.string().optional(),
      totalSize: z.number().int().nonnegative().optional(),
      offset: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
      bytesRead: z.number().int().nonnegative().optional(),
      truncated: z.boolean().optional(),
    }),
  },
  writeFile: {
    request: z.object({
      path: z.string(),
      content: z.string().max(4 * Math.ceil(2 * 1024 * 1024 / 3)),
      expectedHash: z.string().regex(/^[a-f0-9]{64}$/).nullable().optional(),
    }),
    response: optionalError.extend({ hash: z.string().optional() }),
  },
  deleteFile: {
    request: z.object({ path: z.string() }),
    response: optionalError,
  },
  listDirectory: {
    request: z.object({ acceptEncoding: fileRpcEncoding.optional(), path: z.string() }),
    response: optionalError.extend({ entries: z.array(RpcDirectoryEntrySchema).max(MAX_DIRECTORY_RESPONSE_ENTRIES).optional() }),
  },
  createDirectory: {
    request: z.object({ path: z.string() }),
    response: optionalError,
  },
  getDirectoryTree: {
    request: z.object({ acceptEncoding: fileRpcEncoding.optional(), path: z.string(), maxDepth: z.number().int().nonnegative().max(32) }),
    response: optionalError.extend({ tree: RpcTreeNodeSchema.optional() }),
  },
  ripgrep: {
    request: z.object({ acceptEncoding: fileRpcEncoding.optional(), listing: fileListingSchema.optional(), args: z.array(z.string()), cwd: z.string().optional() }),
    response: optionalError.extend({
      exitCode: z.number().int().optional(),
      stdout: z.string().optional(),
      stderr: z.string().optional(),
    }),
  },
} as const;

export type RpcMethodName = keyof typeof commonRpcMethodSchemas;
export type RpcRequestFor<M extends RpcMethodName> = z.infer<(typeof commonRpcMethodSchemas)[M]['request']>;
export type RpcResponseFor<M extends RpcMethodName> = z.infer<(typeof commonRpcMethodSchemas)[M]['response']>;
export const rpcMethodNames = Object.freeze(Object.keys(commonRpcMethodSchemas) as RpcMethodName[]);

export const legacyRpcReadCompatibleMethodNames = Object.freeze([
  'readFile',
  'listDirectory',
  'getDirectoryTree',
  'get-system-metrics',
] as const satisfies readonly RpcMethodName[]);

const legacyRpcReadCompatibleMethods = new Set<string>(legacyRpcReadCompatibleMethodNames);

export function isLegacyRpcReadCompatibleMethod(method: string): boolean {
  return legacyRpcReadCompatibleMethods.has(method);
}

const rpcReadOnlyMethods = new Set<string>([
  ...legacyRpcReadCompatibleMethodNames,
  'desktop-session-preview',
]);

const sessionControlRpcMethods = new Set<string>([
  'abort',
  'permission',
  'permission-mode',
  'switch',
  'goal-action',
  'native-action',
  'killSession',
  'bash',
  'exec',
  'writeFile',
  'deleteFile',
  'createDirectory',
]);

/** Methods whose session-scoped execution requires the caller's current control lease. */
export function isSessionControlRpcMethod(method: string): boolean {
  return sessionControlRpcMethods.has(method);
}

/** Unknown extension methods are treated as side-effecting and require durable replay protection. */
export function isRpcMethodReplayProtected(method: string): boolean {
  return !rpcReadOnlyMethods.has(method);
}

export type RpcReadFileRequest = z.infer<(typeof commonRpcMethodSchemas)['readFile']['request']>;
export type RpcReadFileResponse = z.infer<(typeof commonRpcMethodSchemas)['readFile']['response']>;
export type RpcWriteFileRequest = z.infer<(typeof commonRpcMethodSchemas)['writeFile']['request']>;
export type RpcWriteFileResponse = z.infer<(typeof commonRpcMethodSchemas)['writeFile']['response']>;
export type RpcDeleteFileRequest = z.infer<(typeof commonRpcMethodSchemas)['deleteFile']['request']>;
export type RpcDeleteFileResponse = z.infer<(typeof commonRpcMethodSchemas)['deleteFile']['response']>;
export type RpcListDirectoryRequest = z.infer<(typeof commonRpcMethodSchemas)['listDirectory']['request']>;
export type RpcListDirectoryResponse = z.infer<(typeof commonRpcMethodSchemas)['listDirectory']['response']>;
export type RpcCreateDirectoryRequest = z.infer<(typeof commonRpcMethodSchemas)['createDirectory']['request']>;
export type RpcCreateDirectoryResponse = z.infer<(typeof commonRpcMethodSchemas)['createDirectory']['response']>;
export type RpcGetDirectoryTreeRequest = z.infer<(typeof commonRpcMethodSchemas)['getDirectoryTree']['request']>;
export type RpcGetDirectoryTreeResponse = z.infer<(typeof commonRpcMethodSchemas)['getDirectoryTree']['response']>;
export type RpcRipgrepRequest = z.infer<(typeof commonRpcMethodSchemas)['ripgrep']['request']>;
export type RpcRipgrepResponse = z.infer<(typeof commonRpcMethodSchemas)['ripgrep']['response']>;
export type RpcDirectoryEntry = z.infer<typeof RpcDirectoryEntrySchema>;
export type RpcTreeNode = z.infer<typeof RpcTreeNodeSchema>;
export type RpcSpawnSessionRequest = z.infer<(typeof commonRpcMethodSchemas)['spawn-agenthub-session']['request']>;
export type RpcSpawnSessionResult = z.infer<(typeof commonRpcMethodSchemas)['spawn-agenthub-session']['response']>;
export type RpcResumeSessionRequest = z.infer<(typeof commonRpcMethodSchemas)['resume-agenthub-session']['request']>;
export type RpcClaudeForkRequest = z.infer<(typeof commonRpcMethodSchemas)['claude-fork-session']['request']>;
export type RpcClaudeDuplicateRequest = z.infer<(typeof commonRpcMethodSchemas)['claude-duplicate-session']['request']>;
export type RpcClaudeForkResult = z.infer<(typeof commonRpcMethodSchemas)['claude-fork-session']['response']>;
export type RpcClaudeRewindPoint = z.infer<typeof claudeRewindPointSchema>;
export type RpcClaudeRewindResult = z.infer<(typeof commonRpcMethodSchemas)['claude-list-rewind-points']['response']>;
export type RpcCodexForkRequest = z.infer<(typeof commonRpcMethodSchemas)['codex-fork-thread']['request']>;
export type RpcCodexDuplicateRequest = z.infer<(typeof commonRpcMethodSchemas)['codex-duplicate-thread']['request']>;
export type RpcCodexForkResult = z.infer<(typeof commonRpcMethodSchemas)['codex-fork-thread']['response']>;
export type RpcCodexRewindPoint = z.infer<typeof codexRewindPointSchema>;
export type RpcCodexRewindResult = z.infer<(typeof commonRpcMethodSchemas)['codex-list-rewind-points']['response']>;
export type RpcCodexModel = z.infer<typeof RpcCodexModelSchema>;
export type RpcCodexModelsResult = z.infer<(typeof commonRpcMethodSchemas)['codex-list-models']['response']>;
export type RpcSystemMetrics = z.infer<(typeof commonRpcMethodSchemas)['get-system-metrics']['response']>;
export type RpcOfficialThread = z.infer<typeof officialThreadSchema>;
export type RpcOfficialThreadState = z.infer<(typeof commonRpcMethodSchemas)['codex-list-official-thread-states']['response']>['threadStates'][number];
export type RpcListOfficialThreadsRequest = z.infer<(typeof commonRpcMethodSchemas)['codex-list-official-threads']['request']>;
export type RpcListOfficialThreadsResult = z.infer<(typeof commonRpcMethodSchemas)['codex-list-official-threads']['response']>;

export type RpcMethodSchema = {
  request: z.ZodTypeAny;
  response: z.ZodTypeAny;
};

export function getRpcMethodSchema(method: string): RpcMethodSchema | undefined {
  return (commonRpcMethodSchemas as Record<string, RpcMethodSchema>)[method];
}

export function parseRpcRequest(method: string, value: unknown): unknown {
  return getRpcMethodSchema(method)?.request.parse(value) ?? value;
}

export function parseRpcResponse(method: string, value: unknown): unknown {
  if (method === 'getDirectoryTree') {
    return getRpcMethodSchema(method)?.response.parse(snapshotDirectoryTreeResponse(value)) ?? value;
  }
  return getRpcMethodSchema(method)?.response.parse(value) ?? value;
}
