import { z } from 'zod';

const id = z.string().trim().min(1).max(512);
const input = z
    .string()
    .max(32000)
    .refine((value) => !!value.trim());
const budget = z.number().int().positive().max(100000000);
const reviewTarget = z.discriminatedUnion('type', [
    z.object({ type: z.literal('uncommittedChanges') }).strict(),
    z.object({ type: z.literal('baseBranch'), branch: id }).strict(),
    z.object({ type: z.literal('commit'), sha: z.string().regex(/^[a-f0-9]{7,64}$/i) }).strict(),
    z.object({ type: z.literal('custom'), instructions: input }).strict(),
]);

export const NativeConfigSchema = z
    .object({
        agent: id.optional(),
        maxTurns: z.number().int().positive().max(500).optional(),
        maxBudgetUsd: z.number().positive().finite().max(10000).optional(),
        report: z.enum(['review', 'tests']).optional(),
    })
    .strict();

// Session-scoped operations only. Never accept raw CLI arguments, a method
// string to forward, a target thread, or a client-provided executable.
export const NativeActionSchema = z.discriminatedUnion('type', [
    z.object({ type: z.literal('clear-pending'), ids: z.array(id).min(1).max(100) }).strict(),
    z.object({ type: z.literal('stop-review'), id }).strict(),
    z
        .object({
            type: z.literal('delegate'),
            expectedDigest: z.string().regex(/^[0-9a-f]{64}$/),
            sourceTurnId: id,
            baseCommit: z.string().regex(/^[a-f0-9]{7,64}$/i),
            summary: z.string().trim().min(1).max(2048),
        })
        .strict(),
    z.object({
        type: z.literal('preview-review'),
        sourceTurnId: id,
        baseCommit: z.string().regex(/^[a-f0-9]{7,64}$/i),
        summary: z.string().trim().min(1).max(2048),
    }).strict(),
    z.object({ type: z.literal('refresh') }).strict(),
    z.object({ type: z.literal('context') }).strict(),
    z.object({ type: z.literal('reload-skills') }).strict(),
    z.object({ type: z.literal('reload-plugins') }).strict(),
    z.object({ type: z.literal('stop-task'), id, runId: id.optional() }).strict(),
    z.object({ type: z.literal('background'), id, runId: id.optional() }).strict(),
    z.object({ type: z.literal('stop-terminal'), id, itemId: id }).strict(),
    z.object({ type: z.literal('queue-add'), messageId: id, text: input }).strict(),
    z.object({ type: z.literal('queue-edit'), id, text: input }).strict(),
    z.object({ type: z.literal('queue-remove'), id }).strict(),
    z.object({ type: z.literal('queue-start'), id }).strict(),
    z.object({ type: z.literal('queue-order'), ids: z.array(id).nonempty().max(200) }).strict(),
    z.object({ type: z.literal('review'), target: reviewTarget }).strict(),
    z
        .object({ type: z.literal('goal'), status: z.enum(['paused', 'active']), tokenBudget: budget.optional() })
        .strict(),
    z.object({ type: z.literal('configure'), config: NativeConfigSchema }).strict(),
]);
export type NativeAction = z.infer<typeof NativeActionSchema>;
export type NativeConfig = z.infer<typeof NativeConfigSchema>;
export const NativeActionRequestSchema = z.object({ generation: id, action: NativeActionSchema }).strict();
export const NativeActionResponseSchema = z.object({
    ok: z.literal(true),
    preview: z.object({
        baseCommit: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i),
        digest: z.string().regex(/^[a-f0-9]{64}$/),
        cwd: z.string().min(1).max(4096),
        bytes: z.number().int().positive().max(131072),
        files: z.array(z.string().min(1).max(4096)).min(1).max(128),
    }).strict().optional(),
    removedIds: z.array(id).max(100).optional(),
}).strict();
export type NativeActionReceipt = Omit<z.infer<typeof NativeActionResponseSchema>, 'ok'>;

const task = z.object({
    id,
    runId: id.optional(),
    role: id.optional(),
    parentId: id.optional(),
    toolUseId: id.optional(),
    title: z.string().max(512),
    detail: z.string().max(2048).optional(),
    status: z.enum(['running', 'background', 'completed', 'failed', 'stopped', 'lost']),
    ambient: z.boolean().optional(),
});
export type NativeTask = z.infer<typeof task>;
export const NativeReportSchema = z
    .object({
        summary: z.string().max(4096),
        passed: z.boolean(),
        findings: z.array(z.string().max(1024)).max(64),
    })
    .strict();
export const DeliveryReceiptSchema = z.object({
    id,
    status: z.enum(['steered', 'queued', 'unconfirmed', 'failed', 'received', 'cancelled']),
});
export type DeliveryReceipt = z.infer<typeof DeliveryReceiptSchema>;

export const NativeRuntimeSchema = z.object({
    pendingIds: z.array(id).max(100).optional(),
    sourceTurnId: id.optional(),
    delegation: z
        .object({
            taskId: id,
            parentSessionId: id,
            sourceTurnId: id,
            machineId: id,
            baseCommit: id,
            summary: z.string().max(2048),
            status: z.enum(['running', 'failed', 'completed', 'stopped', 'lost']),
            digest: id.optional(),
            report: NativeReportSchema.optional(),
        })
        .optional(),
    generation: id,
    observedAt: z.number().int().nonnegative().optional(),
    provider: z.enum(['codex', 'claude']),
    phase: z.enum(['idle', 'running', 'approval', 'input', 'retry', 'offline']),
    capabilities: z.array(z.string().max(64)).max(64),
    tasks: z.array(task).max(128),
    agents: z.array(id).max(128).optional(),
    queue: z
        .array(z.object({ id, messageId: id, text: z.string().max(32000), editable: z.boolean() }))
        .max(200)
        .optional(),
    terminals: z
        .array(z.object({ id, itemId: id, command: z.string().max(1024) }))
        .max(100)
        .optional(),
    notice: z.string().max(1024).optional(),
    retryAt: z.number().optional(),
    context: z.object({ used: z.number(), max: z.number() }).optional(),
    goal: z.object({ status: id, used: z.number(), budget: z.number().nullable() }).optional(),
    steps: z
        .array(z.object({ text: z.string().max(1024), status: id }))
        .max(100)
        .optional(),
    draft: z.string().max(4096).optional(),
    model: id.optional(),
    requestedModel: id.optional(),
    confirmedModel: id.optional(),
    config: NativeConfigSchema.optional(),
    report: NativeReportSchema.optional(),
    delivery: DeliveryReceiptSchema.optional(),
    recentDeliveries: z.array(DeliveryReceiptSchema).max(12).optional().catch(undefined),
});
export type NativeRuntime = z.infer<typeof NativeRuntimeSchema>;
