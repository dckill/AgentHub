import { sessionEnvelopeSchema } from '@artsum/agenthub-wire';
import replay from '../../../agenthub-wire/fixtures/replay.json';
import { expect, it, vi } from 'vitest';
import { createAttachmentFileRecord } from './attachmentMessage';
import { normalizeRawMessage } from './typesRaw';
import { reducer, createReducer } from './reducer/reducer';
import { groupMessagesForDisplay } from '@/hooks/useGroupedMessages';
vi.mock('@/components/tools/knownTools', () => ({ knownTools: {} }));
vi.mock('@/text', () => ({ t: (key: string) => key }));

it('projects an uploaded image outside the collapsed tool card on send and reload', () => {
    const record = createAttachmentFileRecord(
        { ref: 'sessions/s/attachments/image', name: '照片.png', size: 15, mimeType: 'image/png' },
        'file-id',
        10,
    );
    for (const id of ['temp', 'remote']) {
        const message = normalizeRawMessage(id, 'temp', 10, record)!;
        const items = groupMessagesForDisplay(reducer(createReducer(), [message]).messages);
        expect(items).toMatchObject([
            { type: 'message', message: { kind: 'tool-call', tool: { name: 'file', input: { name: '照片.png' } } } },
        ]);
    }
});

it('retains text and pictures across a tool-only page and duplicate replay', () => {
    const state = createReducer();
    const messages = replay
        .map((data) =>
            normalizeRawMessage(data.id, data.id, data.time, {
                role: 'session',
                content: { type: 'session', data: sessionEnvelopeSchema.parse(data) },
            }),
        )
        .filter((message) => message !== null);
    const rendered = new Map<string, ReturnType<typeof reducer>['messages'][number]>();
    for (const page of [messages.slice(0, 1), messages.slice(1, 3), messages.slice(2), messages]) {
        for (const message of reducer(state, page).messages) rendered.set(message.id, message);
    }
    const rows = groupMessagesForDisplay([...rendered.values()]);
    const text = rows.flatMap((row) => (row.type === 'message' && 'text' in row.message ? [row.message.text] : []));
    expect(text).toEqual(['请检查图片 🖼️', '完成 ✅ 中文']);
    expect(
        rows.filter(
            (row) => row.type === 'message' && row.message.kind === 'tool-call' && row.message.tool.name === 'file',
        ),
    ).toHaveLength(1);
});

it('joins only user uploads with exact matching references, including after replay', async () => {
    const { withoutLinkedUploads } = await import('@/hooks/useGroupedMessages');
    const { buildUserMessageContent } = await import('./sendMessageContent');
    const attachment = { ref: 'sessions/id/attachments/one', name: 'photo.jpg', size: 4, mimeType: 'image/jpeg' };
    const record = createAttachmentFileRecord(attachment, 'img', 10);
    const user = buildUserMessageContent({
        text: '查看图片',
        imageReferences: [{ ref: attachment.ref, name: attachment.name }],
        permissionMode: 'default',
        sentFrom: 'android',
        turnOriginDevice: 'device',
        model: null,
        effort: null,
        appendSystemPrompt: '',
    });
    const messages = reducer(createReducer(), [
        normalizeRawMessage('img', 'img', 10, record)!,
        normalizeRawMessage('text', 'text', 12, user)!,
    ]).messages;
    const image = messages.find((m) => m.kind === 'tool-call')!;
    const text = messages.find((m) => m.kind === 'user-text')!;
    expect(text.meta?.imageReferences?.[0]?.ref).toBe(attachment.ref);
    expect(withoutLinkedUploads(messages)).toEqual([text]);
    expect(withoutLinkedUploads([image])).toEqual([image]);
    if (image.kind !== 'tool-call') throw Error('missing file');
    const agent = { ...image, tool: { ...image.tool, input: { ...image.tool.input, userAttachment: false } } };
    expect(withoutLinkedUploads([text, agent])).toEqual([text, agent]);
});
