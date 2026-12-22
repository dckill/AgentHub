import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

describe('send message generation boundary', () => {
    it('binds control preparation and pre-dispatch checks to the account generation', () => {
        const facade = fs.readFileSync(path.resolve(__dirname, '..', 'sync/sync.ts'), 'utf8').replace(/\s+/g, ' ');
        const source = fs
            .readFileSync(path.resolve(__dirname, '..', 'sync/sendSessionMessage.ts'), 'utf8')
            .replace(/\s+/g, ' ');
        const lifecycleSource = fs.readFileSync(path.resolve(__dirname, '..', 'sync/sendMessageLifecycle.ts'), 'utf8');

        expect(facade).toMatch(
            /async sendMessage\(sessionId: string, text: string, options\?: SendMessageOptions\): Promise<SendMessageResult> \{[\s\S]*?const generation = this\.requireAccountGeneration\(\);[\s\S]*?return sendSessionMessage\([\s\S]*?accountLifecycle: this\.accountLifecycle,[\s\S]*?generation, sessionId, text, options,/,
        );
        expect(source).toContain('const isCurrent = () => context.accountLifecycle.isCurrent(generation);');
        expect(source).toMatch(/return runSendMessageLifecycle\(\{[\s\S]*?isCurrent,[\s\S]*?prepare: async \(\) =>/);
        expect(source).toMatch(
            /prepareSendMessage\(\{[\s\S]*?ensureControl: \(initial\) => ensureSendControl\(\{[\s\S]*?isCurrent,[\s\S]*?\}\),[\s\S]*?isCurrent,/,
        );
        expect(source).toMatch(
            /uploadAttachments: async \(imageInputs\) => context\.accountLifecycle\.runRequest\(generation, async \(request\) => uploadImageAttachments\(\{[\s\S]*?isCurrent,\s*signal: request\.signal,\s*\}\),?\s*\),/,
        );
        expect(source).toMatch(/return dispatchSendMessage\(\{[\s\S]*?isCurrent,[\s\S]*?\}\);/);
        expect(source).toMatch(
            /enqueueAttachments: \(attachments\) => enqueueUploadedAttachments\(\{[\s\S]*?isCurrent,[\s\S]*?\}\),/,
        );
        expect(source).toMatch(
            /enqueueText: \(content\) => enqueueTextMessage\(\{[\s\S]*?isCurrent,[\s\S]*?\}\)\.then/,
        );
        expect(lifecycleSource).toContain('if (!isCurrent()) {');
        expect(lifecycleSource).toContain('return { sent: false, failedAttachments: result.failedAttachments };');
    });
});
