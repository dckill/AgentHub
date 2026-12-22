import { expect, it, vi } from 'vitest';
import { createImagePublisher } from './generatedImagePublisher';

it('associates a generated file with its original turn and falls back to a saved path on upload failure', async () => {
    const sendSessionProtocolMessage = vi.fn();
    const uploadImage = vi
        .fn()
        .mockResolvedValueOnce({
            t: 'file',
            name: 'pic.png',
            ref: 'sessions/s/attachments/pic',
            size: 3,
            mimeType: 'image/png',
        })
        .mockRejectedValueOnce(new Error('offline'));
    const publisher = createImagePublisher();
    for (const turn of ['a', 'b']) {
        publisher.publish(
            { sendSessionProtocolMessage, uploadImage },
            { type: 'generated_image', result: 'AQID', savedPath: '/repo/img.png' },
            turn,
        );
    }
    await publisher.drain();
    expect(sendSessionProtocolMessage).toHaveBeenCalledWith(
        expect.objectContaining({ turn: 'a', ev: expect.objectContaining({ t: 'file' }) }),
    );
    expect(sendSessionProtocolMessage).toHaveBeenCalledWith(
        expect.objectContaining({ turn: 'b', ev: { t: 'text', text: '![Image](</repo/img.png>)' } }),
    );
});

it('bounds shutdown and never publishes late output on a closed channel', async () => {
    vi.useFakeTimers();
    try {
        let finish!: (value: unknown) => void;
        const session = {
            sendSessionProtocolMessage: vi.fn(),
            uploadImage: vi.fn(
                () =>
                    new Promise((resolve) => {
                        finish = resolve;
                    }),
            ) as any,
        };
        const publisher = createImagePublisher();
        publisher.publish(session, { type: 'generated_image', result: 'AQID' }, 'a');
        const drain = publisher.drain();
        await vi.advanceTimersByTimeAsync(2501);
        await drain;
        finish({ t: 'file' });
        await vi.runAllTimersAsync();
        expect(session.sendSessionProtocolMessage).not.toHaveBeenCalled();
    } finally {
        vi.useRealTimers();
    }
});
