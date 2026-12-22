import { registerMachineRecovery } from './machineRecovery';
import { Prisma } from "@prisma/client";
import { eventRouter } from "@/app/events/eventRouter";
import { Fastify } from "../types";
import { z } from "zod";
import { db } from "@/storage/db";
import { inTx } from "@/storage/inTx";
import { enqueueUpdate } from "@/app/events/outbox";
import { log } from "@/utils/log";
import { MAX_ENCRYPTED_HEADER_CHARS, MAX_ENCRYPTED_KEY_CHARS, MAX_ENCRYPTED_STATE_CHARS, MAX_IDENTIFIER_CHARS } from "../utils/validationLimits";
import { randomKeyNaked } from "@/utils/randomKeyNaked";
import { allocateUserSeq, allocateUserSeqBatch } from "@/storage/seq";
import { buildNewMachineUpdate, buildUpdateMachineUpdate, buildDeleteMachineUpdate } from "@/app/events/eventRouter";
import { AccountQuotaError, findOrCreateWithinAccountQuota, readAccountQuotas } from "../utils/accountQuotas";

const accountQuotas = readAccountQuotas();

export function machinesRoutes(app: Fastify) {
    const rememberRegistration = registerMachineRecovery(app);
    app.post('/v1/machines', {
        preHandler: app.authenticate,
        schema: {
            body: z.object({
                id: z.string().max(MAX_IDENTIFIER_CHARS),
                metadata: z.string().max(MAX_ENCRYPTED_HEADER_CHARS * 2), // Encrypted metadata
                daemonState: z.string().max(MAX_ENCRYPTED_STATE_CHARS).optional(), // Encrypted daemon state
                dataEncryptionKey: z.string().max(MAX_ENCRYPTED_KEY_CHARS).nullish()
            })
        }
    }, async (request, reply) => {
        const userId = request.userId;
        const { id, metadata, daemonState, dataEncryptionKey } = request.body;

        let updateSeqs!: number[];
        const { row: machine, created } = await findOrCreateWithinAccountQuota(
            () => db.machine.findFirst({ where: { accountId: userId, id } }),
            {
                resource: 'machines',
                limit: accountQuotas.machines,
                count: (tx) => tx.machine.count({ where: { accountId: userId } }),
                create: async (tx) => {
                    updateSeqs = await allocateUserSeqBatch(userId, 2, tx);
                    return tx.machine.create({
                        data: {
                            id,
                            accountId: userId,
                            metadata,
                            metadataVersion: 1,
                            daemonState: daemonState || null,
                            daemonStateVersion: daemonState ? 1 : 0,
                            dataEncryptionKey: dataEncryptionKey ? new Uint8Array(Buffer.from(dataEncryptionKey, 'base64')) : undefined,
                            active: false,
                        }
                    });
                }
            },
        ).catch(error => {
            if (error instanceof AccountQuotaError) {
                reply.code(429).send({ error: 'quota-exceeded', resource: 'machines', limit: error.limit });
                return { row: null, created: false };
            }
            if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
                reply.code(409).send({ error: 'machine-id-conflict' });
                return { row: null, created: false };
            }
            throw error;
        });
        if (!machine) return reply;
        if (!created && daemonState) rememberRegistration(userId, id, machine.createdAt, metadata, dataEncryptionKey ?? null);

        if (created) {
            // Emit both new-machine and update-machine events for backward compatibility
            const [updSeq1, updSeq2] = updateSeqs;
            
            // Emit new-machine event with all data including dataEncryptionKey
            const newMachinePayload = buildNewMachineUpdate(machine, updSeq1, randomKeyNaked(12));
            eventRouter.emitUpdate({
                userId,
                payload: newMachinePayload,
                recipientFilter: { type: 'user-scoped-only' }
            });

            // Emit update-machine event for backward compatibility (without dataEncryptionKey)
            const machineMetadata = {
                version: 1,
                value: metadata
            };
            const updatePayload = buildUpdateMachineUpdate(machine.id, updSeq2, randomKeyNaked(12), machineMetadata);
            eventRouter.emitUpdate({
                userId,
                payload: updatePayload,
                recipientFilter: { type: 'machine-scoped-only', machineId: machine.id }
            });
        }
        return reply.send({
            machine: {
                id: machine.id,
                metadata: machine.metadata,
                metadataVersion: machine.metadataVersion,
                daemonState: machine.daemonState,
                daemonStateVersion: machine.daemonStateVersion,
                dataEncryptionKey: machine.dataEncryptionKey ? Buffer.from(machine.dataEncryptionKey).toString('base64') : null,
                active: machine.active,
                activeAt: machine.lastActiveAt.getTime(),  // Return as activeAt for API consistency
                createdAt: machine.createdAt.getTime(),
                updatedAt: machine.updatedAt.getTime()
            }
        });
    });


    // Machines API
    app.get('/v1/machines', {
        preHandler: app.authenticate,
    }, async (request, reply) => {
        const userId = request.userId;

        const machines = await db.machine.findMany({
            where: { accountId: userId },
            orderBy: { lastActiveAt: 'desc' }
        });

        return machines.map(m => ({
            id: m.id,
            metadata: m.metadata,
            metadataVersion: m.metadataVersion,
            daemonState: m.daemonState,
            daemonStateVersion: m.daemonStateVersion,
            dataEncryptionKey: m.dataEncryptionKey ? Buffer.from(m.dataEncryptionKey).toString('base64') : null,
            seq: m.seq,
            active: m.active,
            activeAt: m.lastActiveAt.getTime(),
            createdAt: m.createdAt.getTime(),
            updatedAt: m.updatedAt.getTime()
        }));
    });

    // GET /v1/machines/:id - Get single machine by ID
    app.get('/v1/machines/:id', {
        preHandler: app.authenticate,
        schema: {
            params: z.object({
                id: z.string()
            })
        }
    }, async (request, reply) => {
        const userId = request.userId;
        const { id } = request.params;

        const machine = await db.machine.findFirst({
            where: {
                accountId: userId,
                id: id
            }
        });

        if (!machine) {
            return reply.code(404).send({ error: 'Machine not found' });
        }

        return {
            machine: {
                id: machine.id,
                metadata: machine.metadata,
                metadataVersion: machine.metadataVersion,
                daemonState: machine.daemonState,
                daemonStateVersion: machine.daemonStateVersion,
                dataEncryptionKey: machine.dataEncryptionKey ? Buffer.from(machine.dataEncryptionKey).toString('base64') : null,
                seq: machine.seq,
                active: machine.active,
                activeAt: machine.lastActiveAt.getTime(),
                createdAt: machine.createdAt.getTime(),
                updatedAt: machine.updatedAt.getTime()
            }
        };
    });

    // DELETE /v1/machines/:id - Remove a machine and its access keys.
    // Sessions spawned by this machine are preserved so history is not lost.
    app.delete('/v1/machines/:id', {
        preHandler: app.authenticate,
        schema: {
            params: z.object({
                id: z.string()
            })
        }
    }, async (request, reply) => {
        const userId = request.userId;
        const { id } = request.params;

        const deleted = await inTx(async (tx) => {
            const machine = await tx.machine.findFirst({
                where: { accountId: userId, id }
            });
            if (!machine) {
                return false;
            }

            await tx.accessKey.deleteMany({
                where: { accountId: userId, machineId: id }
            });

            await tx.machine.delete({
                where: { id }
            });

            const updSeq = await allocateUserSeq(userId, tx);
            const updatePayload = buildDeleteMachineUpdate(id, updSeq, randomKeyNaked(12));
            await enqueueUpdate(tx, {
                userId,
                payload: updatePayload,
                recipientFilter: { type: 'user-scoped-only' },
            });
            log({ module: 'machines', machineId: id, userId }, 'Machine deleted');

            return true;
        });

        if (!deleted) {
            return reply.code(404).send({ error: 'Machine not found' });
        }

        return reply.send({ success: true });
    });

}
