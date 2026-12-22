import { notifySessionInvalidation } from '@/app/presence/sessionInvalidation';
import { eventRouter, buildNewSessionUpdate, buildSessionActivityEphemeral } from "@/app/events/eventRouter";
import { type Fastify } from "../types";
import { db } from "@/storage/db";
import { z } from "zod";
import { Prisma } from "@prisma/client";
import { log } from "@/utils/log";
import { randomKeyNaked } from "@/utils/randomKeyNaked";
import { allocateUserSeq } from "@/storage/seq";
import { sessionDelete } from "@/app/session/sessionDelete";
import { MAX_ENCRYPTED_HEADER_CHARS, MAX_ENCRYPTED_KEY_CHARS, MAX_ENCRYPTED_STATE_CHARS, MAX_IDENTIFIER_CHARS } from "../utils/validationLimits";
import { AccountQuotaError, findOrCreateWithinAccountQuota, readAccountQuotas } from "../utils/accountQuotas";
import { activityCache } from "@/app/presence/sessionCache";

const accountQuotas = readAccountQuotas();

export function sessionRoutes(app: Fastify) {

    // Sessions API
    app.get('/v1/sessions', {
        preHandler: app.authenticate,
    }, async (request, reply) => {
        const userId = request.userId;

        const sessions = await db.session.findMany({
            where: { accountId: userId },
            orderBy: { updatedAt: 'desc' },
            select: {
                id: true,
                seq: true,
                createdAt: true,
                updatedAt: true,
                metadata: true,
                runnerEpoch: true,
                metadataVersion: true,
                agentState: true,
                agentStateVersion: true,
                dataEncryptionKey: true,
                active: true,
                lastActiveAt: true,
                thinking: true,
                thinkingAt: true,
                // messages: {
                //     orderBy: { seq: 'desc' },
                //     take: 1,
                //     select: {
                //         id: true,
                //         seq: true,
                //         content: true,
                //         localId: true,
                //         createdAt: true
                //     }
                // }
            }
        });

        return reply.send({
            sessions: sessions.map((v) => {
                // const lastMessage = v.messages[0];
                const sessionUpdatedAt = v.updatedAt.getTime();
                // const lastMessageCreatedAt = lastMessage ? lastMessage.createdAt.getTime() : 0;

                return {
                    id: v.id,
                    seq: v.seq,
                    runnerEpoch: v.runnerEpoch,
                    createdAt: v.createdAt.getTime(),
                    updatedAt: sessionUpdatedAt,
                    active: v.active,
                    activeAt: v.lastActiveAt.getTime(),
                    thinking: v.thinking,
                    thinkingAt: v.thinkingAt?.getTime() ?? null,
                    metadata: v.metadata,
                    metadataVersion: v.metadataVersion,
                    agentState: v.agentState,
                    agentStateVersion: v.agentStateVersion,
                    dataEncryptionKey: v.dataEncryptionKey ? Buffer.from(v.dataEncryptionKey).toString('base64') : null,
                    lastMessage: null
                };
            })
        });
    });

    app.get('/v1/sessions/:sessionId', {
        preHandler: app.authenticate,
        schema: {
            params: z.object({
                sessionId: z.string()
            })
        }
    }, async (request, reply) => {
        const userId = request.userId;
        const { sessionId } = request.params;

        const session = await db.session.findFirst({
            where: { accountId: userId, id: sessionId },
            select: {
                id: true,
                seq: true,
                createdAt: true,
                updatedAt: true,
                metadata: true,
                runnerEpoch: true,
                metadataVersion: true,
                agentState: true,
                agentStateVersion: true,
                dataEncryptionKey: true,
                active: true,
                lastActiveAt: true,
                thinking: true,
                thinkingAt: true,
            }
        });

        if (!session) {
            return reply.code(404).send({ error: 'Session not found' });
        }

        return reply.send({
            session: {
                id: session.id,
                seq: session.seq,
                createdAt: session.createdAt.getTime(),
                updatedAt: session.updatedAt.getTime(),
                active: session.active,
                activeAt: session.lastActiveAt.getTime(),
                thinking: session.thinking,
                thinkingAt: session.thinkingAt?.getTime() ?? null,
                metadata: session.metadata,
                runnerEpoch: session.runnerEpoch,
                metadataVersion: session.metadataVersion,
                agentState: session.agentState,
                agentStateVersion: session.agentStateVersion,
                dataEncryptionKey: session.dataEncryptionKey ? Buffer.from(session.dataEncryptionKey).toString('base64') : null,
                lastMessage: null,
            }
        });
    });

    // V2 Sessions API - Active sessions only
    app.get('/v2/sessions/active', {
        preHandler: app.authenticate,
        schema: {
            querystring: z.object({
                limit: z.coerce.number().int().min(1).max(500).default(150)
            }).optional()
        }
    }, async (request, reply) => {
        const userId = request.userId;
        const limit = request.query?.limit || 150;

        const sessions = await db.session.findMany({
            where: {
                accountId: userId,
                active: true,
                lastActiveAt: { gt: new Date(Date.now() - 1000 * 60 * 15) /* 15 minutes */ }
            },
            orderBy: { lastActiveAt: 'desc' },
            take: limit,
            select: {
                id: true,
                seq: true,
                createdAt: true,
                updatedAt: true,
                metadata: true,
                runnerEpoch: true,
                metadataVersion: true,
                agentState: true,
                agentStateVersion: true,
                dataEncryptionKey: true,
                active: true,
                lastActiveAt: true,
                thinking: true,
                thinkingAt: true,
            }
        });

        return reply.send({
            sessions: sessions.map((v) => ({
                id: v.id,
                seq: v.seq,
                runnerEpoch: v.runnerEpoch,
                createdAt: v.createdAt.getTime(),
                updatedAt: v.updatedAt.getTime(),
                active: v.active,
                activeAt: v.lastActiveAt.getTime(),
                thinking: v.thinking,
                thinkingAt: v.thinkingAt?.getTime() ?? null,
                metadata: v.metadata,
                metadataVersion: v.metadataVersion,
                agentState: v.agentState,
                agentStateVersion: v.agentStateVersion,
                dataEncryptionKey: v.dataEncryptionKey ? Buffer.from(v.dataEncryptionKey).toString('base64') : null,
            }))
        });
    });

    // V2 Sessions API - Cursor-based pagination with change tracking
    app.get('/v2/sessions', {
        preHandler: app.authenticate,
        schema: {
            querystring: z.object({
                cursor: z.string().optional(),
                limit: z.coerce.number().int().min(1).max(200).default(50),
                changedSince: z.coerce.number().int().positive().optional()
            }).optional()
        }
    }, async (request, reply) => {
        const userId = request.userId;
        const { cursor, limit = 50, changedSince } = request.query || {};

        // Decode cursor - simple ID-based cursor
        let cursorSessionId: string | undefined;
        if (cursor) {
            if (cursor.startsWith('cursor_v1_')) {
                cursorSessionId = cursor.substring(10);
            } else {
                return reply.code(400).send({ error: 'Invalid cursor format' });
            }
        }

        // Build where clause
        const where: Prisma.SessionWhereInput = { accountId: userId };

        // Add changedSince filter (just a filter, doesn't affect pagination)
        if (changedSince) {
            where.updatedAt = {
                gt: new Date(changedSince)
            };
        }

        // Add cursor pagination - always by ID descending (most recent first)
        if (cursorSessionId) {
            where.id = {
                lt: cursorSessionId  // Get sessions with ID less than cursor (for desc order)
            };
        }

        // Always sort by ID descending for consistent pagination
        const orderBy = { id: 'desc' as const };

        const sessions = await db.session.findMany({
            where,
            orderBy,
            take: limit + 1, // Fetch one extra to determine if there are more
            select: {
                id: true,
                seq: true,
                createdAt: true,
                updatedAt: true,
                metadata: true,
                runnerEpoch: true,
                metadataVersion: true,
                agentState: true,
                agentStateVersion: true,
                dataEncryptionKey: true,
                active: true,
                lastActiveAt: true,
                thinking: true,
                thinkingAt: true,
            }
        });

        // Check if there are more results
        const hasNext = sessions.length > limit;
        const resultSessions = hasNext ? sessions.slice(0, limit) : sessions;

        // Generate next cursor - simple ID-based cursor
        let nextCursor: string | null = null;
        if (hasNext && resultSessions.length > 0) {
            const lastSession = resultSessions[resultSessions.length - 1];
            nextCursor = `cursor_v1_${lastSession.id}`;
        }

        return reply.send({
            sessions: resultSessions.map((v) => ({
                id: v.id,
                seq: v.seq,
                runnerEpoch: v.runnerEpoch,
                createdAt: v.createdAt.getTime(),
                updatedAt: v.updatedAt.getTime(),
                active: v.active,
                activeAt: v.lastActiveAt.getTime(),
                thinking: v.thinking,
                thinkingAt: v.thinkingAt?.getTime() ?? null,
                metadata: v.metadata,
                metadataVersion: v.metadataVersion,
                agentState: v.agentState,
                agentStateVersion: v.agentStateVersion,
                dataEncryptionKey: v.dataEncryptionKey ? Buffer.from(v.dataEncryptionKey).toString('base64') : null,
            })),
            nextCursor,
            hasNext
        });
    });

    // Create or load session by tag
    app.post('/v1/sessions', {
        schema: {
            body: z.object({
                tag: z.string().max(MAX_IDENTIFIER_CHARS),
                metadata: z.string().max(MAX_ENCRYPTED_HEADER_CHARS * 2),
                agentState: z.string().max(MAX_ENCRYPTED_STATE_CHARS).nullish(),
                dataEncryptionKey: z.string().max(MAX_ENCRYPTED_KEY_CHARS).nullish()
            })
        },
        preHandler: app.authenticate
    }, async (request, reply) => {
        const userId = request.userId;
        const { tag, metadata, dataEncryptionKey } = request.body;

        let updSeq!: number;
        const { row: session, created } = await findOrCreateWithinAccountQuota(
            () => db.session.findFirst({ where: { accountId: userId, tag } }),
            {
                resource: 'sessions',
                limit: accountQuotas.sessions,
                count: (tx) => tx.session.count({ where: { accountId: userId } }),
                create: async (tx) => {
                    updSeq = await allocateUserSeq(userId, tx);
                    return tx.session.create({
                        data: {
                            accountId: userId,
                            tag,
                            metadata,
                            dataEncryptionKey: dataEncryptionKey ? new Uint8Array(Buffer.from(dataEncryptionKey, 'base64')) : undefined
                        }
                    });
                }
            },
        ).catch(error => {
            if (error instanceof AccountQuotaError) {
                reply.code(429).send({ error: 'quota-exceeded', resource: 'sessions', limit: error.limit });
                return { row: null, created: false };
            }
            throw error;
        });
        if (!session) return reply;

        if (created) {
            eventRouter.emitUpdate({
                userId,
                payload: buildNewSessionUpdate(session, updSeq, randomKeyNaked(12)),
                recipientFilter: { type: 'user-scoped-only' },
            });
        } else {
            activityCache.resumeSessionUpdates(session.id);
        }
        return reply.send({
            session: {
                id: session.id,
                seq: session.seq,
                metadata: session.metadata,
                runnerEpoch: session.runnerEpoch,
                metadataVersion: session.metadataVersion,
                agentState: session.agentState,
                agentStateVersion: session.agentStateVersion,
                dataEncryptionKey: session.dataEncryptionKey ? Buffer.from(session.dataEncryptionKey).toString('base64') : null,
                active: session.active,
                activeAt: session.lastActiveAt.getTime(),
                thinking: session.thinking,
                thinkingAt: session.thinkingAt?.getTime() ?? null,
                createdAt: session.createdAt.getTime(),
                updatedAt: session.updatedAt.getTime(),
                lastMessage: null
            }
        });
    });

    app.get('/v1/sessions/:sessionId/messages', {
        schema: {
            params: z.object({
                sessionId: z.string()
            })
        },
        preHandler: app.authenticate
    }, async (request, reply) => {
        const userId = request.userId;
        const { sessionId } = request.params;

        // Verify session belongs to user
        const session = await db.session.findFirst({
            where: {
                id: sessionId,
                accountId: userId
            }
        });

        if (!session) {
            return reply.code(404).send({ error: 'Session not found' });
        }

        const messages = await db.sessionMessage.findMany({
            where: { sessionId },
            orderBy: { createdAt: 'desc' },
            take: 150,
            select: {
                id: true,
                seq: true,
                localId: true,
                content: true,
                createdAt: true,
                updatedAt: true
            }
        });

        return reply.send({
            messages: messages.map((v) => ({
                id: v.id,
                seq: v.seq,
                content: v.content,
                localId: v.localId,
                createdAt: v.createdAt.getTime(),
                updatedAt: v.updatedAt.getTime()
            }))
        });
    });

    // Archive session (force deactivate)
    app.post('/v1/sessions/:sessionId/archive', {
        schema: {
            params: z.object({
                sessionId: z.string()
            }),
            body: z.union([
                z.object({
                    metadata: z.string().max(MAX_ENCRYPTED_HEADER_CHARS * 2).optional(),
                    expectedMetadataVersion: z.number().int().nonnegative().optional(),
                    runnerEpoch: z.number().int().nonnegative().optional(),
                }).refine(
                    (body) => (body.metadata === undefined) === (body.expectedMetadataVersion === undefined),
                    { message: 'metadata and expectedMetadataVersion must be supplied together' },
                ),
                z.null(),
            ]).optional(),
        },
        preHandler: app.authenticate
    }, async (request, reply) => {
        const userId = request.userId;
        const { sessionId } = request.params;
        const archiveMetadata = !request.body || request.body.metadata === undefined
            ? undefined
            : {
                metadata: request.body.metadata,
                expectedMetadataVersion: request.body.expectedMetadataVersion!,
            };

        // Clear before the write: a heartbeat validation may already be in
        // flight and must not re-cache or reactivate this session.
        activityCache.clearSessionUpdates(sessionId);

        const archivedAt = new Date();
        let result;
        try {
            result = await db.session.updateMany({
                where: {
                    id: sessionId,
                    accountId: userId,
                    ...(request.body?.runnerEpoch !== undefined ? { runnerEpoch: request.body.runnerEpoch } : {}),
                    ...(archiveMetadata ? { metadataVersion: archiveMetadata.expectedMetadataVersion } : {}),
                },
                data: {
                    runnerEpoch: { increment: 1 },
                    active: false,
                    lastActiveAt: archivedAt,
                    thinking: false,
                    thinkingAt: archivedAt,
                    ...(archiveMetadata ? {
                        metadata: archiveMetadata.metadata,
                        metadataVersion: archiveMetadata.expectedMetadataVersion + 1,
                    } : {}),
                }
            });
        } catch (error) {
            activityCache.resumeSessionUpdates(sessionId);
            throw error;
        }

        if (result.count === 0) {
            activityCache.resumeSessionUpdates(sessionId);
            return reply.code(archiveMetadata ? 409 : 404).send({
                error: archiveMetadata ? 'Session metadata version mismatch' : 'Session not found',
            });
        }

        notifySessionInvalidation(sessionId, userId);
        // Notify all clients about the session deactivation
        const sessionActivity = buildSessionActivityEphemeral(sessionId, false, Date.now(), false);
        eventRouter.emitEphemeral({
            userId,
            payload: sessionActivity,
            recipientFilter: { type: 'user-scoped-only' }
        });

        return reply.send({ success: true });
    });

    // Delete session
    app.post('/v1/sessions/:sessionId/prune-empty', {
        schema: {
            params: z.object({ sessionId: z.string() }),
            body: z.object({
                metadataVersion: z.number().int().nonnegative(),
                runnerEpoch: z.number().int().nonnegative(),
                agentStateVersion: z.number().int().nonnegative(),
            }).strict(),
        },
        preHandler: app.authenticate,
    }, async (request, reply) => {
        const { sessionId } = request.params;
        const deleted = await sessionDelete({ uid: request.userId }, sessionId, request.body);
        if (deleted) {
            activityCache.clearSessionUpdates(sessionId);
            notifySessionInvalidation(sessionId, request.userId);
        }
        return reply.send({ deleted });
    });

    app.delete('/v1/sessions/:sessionId', {
        schema: {
            params: z.object({
                sessionId: z.string()
            })
        },
        preHandler: app.authenticate
    }, async (request, reply) => {
        const userId = request.userId;
        const { sessionId } = request.params;

        activityCache.clearSessionUpdates(sessionId);
        let deleted;
        try {
            deleted = await sessionDelete({ uid: userId }, sessionId);
        } catch (error) {
            activityCache.resumeSessionUpdates(sessionId);
            throw error;
        }

        if (!deleted) {
            activityCache.resumeSessionUpdates(sessionId);
            return reply.code(404).send({ error: 'Session not found or not owned by user' });
        }

        notifySessionInvalidation(sessionId, userId);
        return reply.send({ success: true });
    });
}
