import { createEnvelope } from '@artsum/agenthub-wire';
import { readGeneratedImage } from '@/api/generatedImage';
import type { ApiSessionClient } from '@/api/apiSession';
import { logger } from '@/ui/logger';
import type { EventMsg } from './codexAppServerTypes';

type Owner = Pick<ApiSessionClient, 'uploadImage' | 'sendSessionProtocolMessage'>;

export function createImagePublisher() {
    const imagePublishes = new Set<Promise<void>>();
    let imageChannelClosed = false;

    return {
        publish(owner: Owner, msg: EventMsg, turn: string) {
            const fallback = () => {
                if (imageChannelClosed) return;
                const text =
                    typeof msg.savedPath === 'string' && msg.savedPath
                        ? '![Image](<' + msg.savedPath + '>)'
                        : 'Codex 未返回可读取的图片。';
                owner.sendSessionProtocolMessage(createEnvelope('agent', { t: 'text', text }, { turn }));
            };
            const publish = async () => {
                const bytes =
                    typeof msg.result === 'string' && msg.result && msg.result.length <= 14_000_000
                        ? Buffer.from(msg.result.replace(/^data:image\/[^;]+;base64,/, ''), 'base64')
                        : typeof msg.savedPath === 'string'
                          ? await readGeneratedImage(msg.savedPath)
                          : null;
                if (!bytes || !owner.uploadImage) return fallback();
                const file = await owner.uploadImage(bytes);
                if (imageChannelClosed) return;
                owner.sendSessionProtocolMessage(createEnvelope('agent', file, { turn }));
            };
            if (imageChannelClosed) return;
            const task = publish()
                .catch(fallback)
                .catch((error) => {
                    logger.debug('[Codex] Failed to report generated image', error);
                });
            imagePublishes.add(task);
            void task.finally(() => imagePublishes.delete(task));
        },
        async drain() {
            if (imagePublishes.size) {
                let timer: ReturnType<typeof setTimeout> | undefined;
                try {
                    await Promise.race([
                        Promise.allSettled([...imagePublishes]),
                        new Promise<void>((resolve) => {
                            timer = setTimeout(resolve, 2500);
                        }),
                    ]);
                } finally {
                    clearTimeout(timer);
                }
            }
            imageChannelClosed = true;
        },
    };
}
