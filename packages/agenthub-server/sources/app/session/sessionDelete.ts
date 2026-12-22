import { Context } from "@/context";
import { inTx } from "@/storage/inTx";
import { buildDeleteSessionUpdate } from "@/app/events/eventRouter";
import { enqueueUpdate } from "@/app/events/outbox";
import { allocateUserSeq } from "@/storage/seq";
import { randomKeyNaked } from "@/utils/randomKeyNaked";
import { log } from "@/utils/log";
import { enqueueSessionAttachmentCleanup } from "@/storage/attachmentUploads";

/**
 * Delete a session and all its related data.
 * Handles:
 * - Deleting all session messages
 * - Deleting all usage reports for the session
 * - Deleting all access keys for the session
 * - Deleting the session itself
 * - Sending socket notification to all connected clients
 * 
 * @param ctx - Context with user information
 * @param sessionId - ID of the session to delete
 * @returns true if deletion was successful, false if session not found or not owned by user
 */
export async function sessionDelete(ctx: Context, sessionId: string, empty?: { metadataVersion: number; runnerEpoch: number; agentStateVersion: number }): Promise<boolean> {
    return await inTx(async (tx) => {
        if (empty) {
            const before = new Date(Date.now() - 86_400_000);
            if (await tx.attachmentUpload.count({ where: { sessionId } })) return false;
            // Never run cascading cleanup on this path. Recheck all conditions in the DELETE itself.
            const removed = await tx.session.deleteMany({ where: {
                id: sessionId, accountId: ctx.uid, metadataVersion: empty.metadataVersion,
                runnerEpoch: empty.runnerEpoch, agentStateVersion: empty.agentStateVersion,
                active: false, thinking: false, seq: 0, lastActiveAt: { lt: before }, updatedAt: { lt: before },
                messages: { none: {} }, usageReports: { none: {} }, accessKeys: { none: {} },
            } });
            if (!removed.count) return false;
        } else {
            // Verify session exists and belongs to the user
            const session = await tx.session.findFirst({
                where: {
                    id: sessionId,
                    accountId: ctx.uid
                }
            });

            if (!session) {
                log({
                    module: 'session-delete',
                    userId: ctx.uid,
                    sessionId
                }, `Session not found or not owned by user`);
                return false;
            }

            // Delete all related data
            // Note: Order matters to avoid foreign key constraint violations

            // 1. Delete session messages
            const deletedMessages = await tx.sessionMessage.deleteMany({
                where: { sessionId }
            });
            log({
                module: 'session-delete',
                userId: ctx.uid,
                sessionId,
                deletedCount: deletedMessages.count
            }, `Deleted ${deletedMessages.count} session messages`);

            // 2. Delete usage reports
            const deletedReports = await tx.usageReport.deleteMany({
                where: { sessionId }
            });
            log({
                module: 'session-delete',
                userId: ctx.uid,
                sessionId,
                deletedCount: deletedReports.count
            }, `Deleted ${deletedReports.count} usage reports`);

            // 3. Delete access keys
            const deletedAccessKeys = await tx.accessKey.deleteMany({
                where: { sessionId }
            });
            log({
                module: 'session-delete',
                userId: ctx.uid,
                sessionId,
                deletedCount: deletedAccessKeys.count
            }, `Deleted ${deletedAccessKeys.count} access keys`);

            await enqueueSessionAttachmentCleanup(tx, sessionId);

            // 4. Delete the session itself
            await tx.session.delete({
                where: { id: sessionId }
            });
            log({
                module: 'session-delete',
                userId: ctx.uid,
                sessionId
            }, `Session deleted successfully`);

        }
        const updSeq = await allocateUserSeq(ctx.uid, tx);
        const updatePayload = buildDeleteSessionUpdate(sessionId, updSeq, randomKeyNaked(12));
        await enqueueUpdate(tx, {
            userId: ctx.uid,
            payload: updatePayload,
            recipientFilter: { type: 'user-scoped-only' },
        });

        return true;
    });
}
