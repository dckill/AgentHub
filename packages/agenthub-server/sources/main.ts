import { startApi } from "@/app/api/api";
import { log } from "@/utils/log";
import { awaitShutdown, onShutdown } from "@/utils/shutdown";
import { db, disconnectDatabase } from './storage/db';
import { startTimeout } from "./app/presence/timeout";
import { startMetricsServer } from "@/app/monitoring/metrics";
import { activityCache } from "@/app/presence/sessionCache";
import { auth } from "./app/auth/auth";
import { startDatabaseMetricsUpdater } from "@/app/monitoring/metrics2";
import { initEncrypt } from "./modules/encrypt";
import { startOutbox } from "./app/events/outbox";
import { startSyncEventRetention } from "./app/events/syncEventRetention";
import { loadFiles } from "./storage/files";
import { validateServerEnv } from "./config/env";
import { handleMainError } from "./mainErrorHandling";

async function main() {

    validateServerEnv();

    // Storage
    await db.$connect();
    onShutdown('keepAlive:activity-cache', async () => {
        await activityCache.shutdown();
    });
    onShutdown('db', async () => {
        await disconnectDatabase();
    });
    if (process.env.REDIS_URL) {
        const { Redis } = await import('ioredis');
        const redis = new Redis(process.env.REDIS_URL);
        onShutdown('redis-probe', async () => {
            await redis.quit();
        });
        await redis.ping();
    }

    // Initialize auth module
    await initEncrypt();
    await loadFiles();
    await auth.init();
    const stopOutbox = startOutbox();
    onShutdown('outbox', async () => { stopOutbox(); });
    const stopSyncEventRetention = startSyncEventRetention();
    onShutdown('sync-event-retention', async () => { stopSyncEventRetention(); });

    //
    // Start
    //

    await startApi();
    await startMetricsServer();
    startDatabaseMetricsUpdater();
    startTimeout();

    //
    // Ready
    //

    log('Ready');
    await awaitShutdown();
    log('Shutting down...');
    // Every registered ingress, background loop, database, and auxiliary
    // listener has completed at this point. Do not let an unregistered library
    // handle keep the process alive until systemd escalates to SIGKILL.
    process.exit(0);
}

// Process-level error handling
process.on('uncaughtException', (error) => {
    log({
        module: 'process-error',
        level: 'error',
        stack: error.stack,
        name: error.name
    }, `Uncaught Exception: ${error.message}`);

    console.error('Uncaught Exception:', error);
    process.exit(1);
});

process.on('unhandledRejection', (reason, promise) => {
    const errorMsg = reason instanceof Error ? reason.message : String(reason);
    const errorStack = reason instanceof Error ? reason.stack : undefined;

    log({
        module: 'process-error',
        level: 'error',
        stack: errorStack,
        reason: String(reason)
    }, `Unhandled Rejection: ${errorMsg}`);

    console.error('Unhandled Rejection at:', promise, 'reason:', reason);
    process.exit(1);
});

process.on('warning', (warning) => {
    log({
        module: 'process-warning',
        level: 'warn',
        name: warning.name,
        stack: warning.stack
    }, `Process Warning: ${warning.message}`);
});

// Log when the process is about to exit
process.on('exit', (code) => {
    if (code !== 0) {
        log({
            module: 'process-exit',
            level: 'error',
            exitCode: code
        }, `Process exiting with code: ${code}`);
    } else {
        log({
            module: 'process-exit',
            level: 'info',
            exitCode: code
        }, 'Process exiting normally');
    }
});

main().catch(handleMainError);
