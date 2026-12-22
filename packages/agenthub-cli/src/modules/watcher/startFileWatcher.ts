import { logger } from "@/ui/logger";
import { setTimeout as delay } from "node:timers/promises";
import { watch } from "fs/promises";

export function startFileWatcher(file: string, onFileChange: (file: string) => void) {
    const abortController = new AbortController();

    void (async () => {
        let missedCreation = false;
        while (!abortController.signal.aborted) {
            try {
                logger.debug(`[FILE_WATCHER] Starting watcher for ${file}`);
                const watcher = watch(file, { persistent: true, signal: abortController.signal });
                if (missedCreation) {
                    onFileChange(file);
                    missedCreation = false;
                }
                for await (const event of watcher) {
                    if (abortController.signal.aborted) {
                        return;
                    }
                    logger.debug(`[FILE_WATCHER] File changed: ${file}`);
                    onFileChange(file);
                    if (event.eventType === 'rename') break;
                }
            } catch (e: any) {
                if (abortController.signal.aborted) {
                    return;
                }
                logger.debug(`[FILE_WATCHER] Watch error: ${e.message}, restarting watcher in a second`);
                missedCreation = e.code === 'ENOENT';
                await delay(1000, undefined, { signal: abortController.signal }).catch(() => undefined);
            }
        }
    })();

    return () => {
        abortController.abort();
    };
}