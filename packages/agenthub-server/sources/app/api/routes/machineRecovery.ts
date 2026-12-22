import type { MachineRecoveryCommit, MachineRecoveryPreview } from '@artsum/agenthub-wire';
import { z } from 'zod';
import { db } from '@/storage/db';
import { inTx } from '@/storage/inTx';
import { allocateUserSeqBatch } from '@/storage/seq';
import { enqueueUpdate } from '@/app/events/outbox';
import { buildNewMachineUpdate, buildUpdateMachineUpdate } from '@/app/events/eventRouter';
import { randomKeyNaked } from '@/utils/randomKeyNaked';
import type { Fastify } from '../types';

type Candidate = Pick<MachineRecoveryPreview, 'dataEncryptionKey' | 'registrationMetadata' | 'registrationId'> & {
    accountId: string;
    createdAt: number;
    expires: number;
};

const params = z.object({ id: z.string() });
const body = z.object({
    registrationId: z.string(),
    metadataVersion: z.number().int().nonnegative(),
    daemonStateVersion: z.number().int().nonnegative(),
    keepMetadata: z.boolean(),
}).strict() satisfies z.ZodType<MachineRecoveryCommit>;

// Keep a bounded, short-lived copy of full daemon registrations, never session-only posts.
// Re-registering alone must not overwrite an existing key, alias, or running state.
export function registerMachineRecovery(app: Fastify) {
    const candidates = new Map<string, Candidate>();
    const cleanup = setInterval(() => {
        const now = Date.now();
        for (const [id, candidate] of candidates) {
            if (candidate.expires <= now) candidates.delete(id);
        }
    }, 60_000);
    cleanup.unref();
    app.addHook('onClose', async () => {
        clearInterval(cleanup);
        candidates.clear();
    });
    function lookup(id: string, accountId: string) {
        const candidate = candidates.get(id);
        if (candidate && candidate.accountId === accountId && candidate.expires > Date.now()) return candidate;
    }
    app.get('/v1/machines/:id/recovery', {
        preHandler: app.authenticate, schema: { params },
    }, async (request, reply) => {
        reply.header('Cache-Control', 'no-store');
        const { id } = request.params;
        const accountId = request.userId;
        const candidate = lookup(id, accountId);
        if (!candidate) return { preview: null };
        const machine = await db.machine.findFirst({ where: { id, accountId, createdAt: new Date(candidate.createdAt) } });
        if (!machine?.daemonState || !machine.active) return { preview: null };
        return { preview: {
            registrationId: candidate.registrationId,
            dataEncryptionKey: candidate.dataEncryptionKey,
            registrationMetadata: candidate.registrationMetadata,
            metadata: machine.metadata,
            metadataVersion: machine.metadataVersion,
            daemonState: machine.daemonState,
            daemonStateVersion: machine.daemonStateVersion,
        } satisfies MachineRecoveryPreview };
    });
    app.post('/v1/machines/:id/recovery', {
        preHandler: app.authenticate, schema: { params, body },
    }, async (request, reply) => {
        const { id } = request.params;
        const accountId = request.userId;
        const { registrationId, metadataVersion, daemonStateVersion, keepMetadata } = request.body;
        const committed = await inTx(async tx => {
            const candidate = lookup(id, accountId);
            if (!candidate || candidate.registrationId !== registrationId) return false;
            const changed = await tx.machine.updateMany({
                where: { id, accountId, createdAt: new Date(candidate.createdAt), active: true, metadataVersion, daemonStateVersion },
                data: {
                    dataEncryptionKey: candidate.dataEncryptionKey ? new Uint8Array(Buffer.from(candidate.dataEncryptionKey, 'base64')) : null,
                    metadata: keepMetadata ? undefined : candidate.registrationMetadata,
                    metadataVersion: { increment: 1 }, seq: { increment: 1 },
                },
            });
            if (changed.count !== 1) return false;
            const machine = await tx.machine.findFirstOrThrow({ where: { id, accountId } });
            const [first, second] = await allocateUserSeqBatch(accountId, 2, tx);
            await enqueueUpdate(tx, {
                userId: accountId, recipientFilter: { type: 'user-scoped-only' },
                payload: buildNewMachineUpdate(machine, first, randomKeyNaked(12)),
            });
            await enqueueUpdate(tx, {
                userId: accountId, recipientFilter: { type: 'machine-scoped-only', machineId: id },
                payload: buildUpdateMachineUpdate(id, second, randomKeyNaked(12), {
                    value: machine.metadata, version: machine.metadataVersion,
                }),
            });
            return true;
        });
        if (!committed) return reply.code(409).send({ error: 'stale-registration' });
        if (lookup(id, accountId)?.registrationId === registrationId) candidates.delete(id);
        return { success: true };
    });
    return (accountId: string, id: string, createdAt: Date, registrationMetadata: string, dataEncryptionKey: string | null) => {
        candidates.delete(id);
        if (registrationMetadata.length > 32768 || (dataEncryptionKey && dataEncryptionKey.length > 512)) return;
        if (candidates.size >= 256) candidates.delete(candidates.keys().next().value!);
        candidates.set(id, {
            accountId, createdAt: createdAt.getTime(), registrationMetadata, dataEncryptionKey,
            registrationId: randomKeyNaked(18), expires: Date.now() + 15 * 60_000,
        });
    };
}
