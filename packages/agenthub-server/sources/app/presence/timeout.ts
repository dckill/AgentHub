import { notifySessionInvalidation } from '@/app/presence/sessionInvalidation';
import { SESSION_IDLE_TIMEOUT_MS } from './timeoutPolicy';
import { db } from "@/storage/db";
import { delay } from "@/utils/delay";
import { forever } from "@/utils/forever";
import { shutdownSignal } from "@/utils/shutdown";
import { buildMachineActivityEphemeral, buildSessionActivityEphemeral, eventRouter } from "@/app/events/eventRouter";
import { clearExpiredExternalShareCiphertexts } from "@/app/maintenance/externalShareCleanup";
import { backgroundLoopObserver } from "@/app/monitoring/metrics2";
import { activityCache } from "@/app/presence/sessionCache";

export function startTimeout() {
    forever('session-timeout', async () => {
        const cutoff = Date.now() - SESSION_IDLE_TIMEOUT_MS;
        // Find timed out sessions
        const sessions = await db.session.findMany({
            where: {
                active: true,
                lastActiveAt: {
                    lte: new Date(cutoff) // 10 minutes
                }
            }
        });
        for (const session of sessions) {
            if (activityCache.hasRecentSessionHeartbeat(session.id, cutoff)) continue;
            const updated = await db.session.updateManyAndReturn({
                where: { id: session.id, active: true, lastActiveAt: session.lastActiveAt },
                data: { active: false, thinking: false, thinkingAt: new Date() }
            });
            if (updated.length === 0) {
                continue;
            }
            // A timeout permits a fresh scoped runner to recover immediately.
            // Only explicit stops and archives need the full suppression window.
            activityCache.invalidateSession(session.id, session.accountId);
            notifySessionInvalidation(session.id, session.accountId);
            eventRouter.emitEphemeral({
                userId: session.accountId,
                payload: buildSessionActivityEphemeral(session.id, false, updated[0].lastActiveAt.getTime(), false),
                recipientFilter: { type: 'user-scoped-only' }
            });
        }

        // Find timed out machines
        const machines = await db.machine.findMany({
            where: {
                active: true,
                lastActiveAt: {
                    lte: new Date(cutoff) // 10 minutes
                }
            }
        });
        for (const machine of machines) {
            if (activityCache.hasRecentMachineHeartbeat(machine.id, cutoff)) continue;
            const updated = await db.machine.updateManyAndReturn({
                where: { id: machine.id, active: true, lastActiveAt: machine.lastActiveAt },
                data: { active: false }
            });
            if (updated.length === 0) {
                continue;
            }
            eventRouter.emitEphemeral({
                userId: machine.accountId,
                payload: buildMachineActivityEphemeral(machine.id, false, updated[0].lastActiveAt.getTime()),
                recipientFilter: { type: 'user-scoped-only' }
            });
        }

        await clearExpiredExternalShareCiphertexts();

        // Wait for 1 minute
        await delay(1000 * 60, shutdownSignal);
    }, backgroundLoopObserver);
}
