import type { AuthCredentials } from '@/auth/tokenStorage';
import { Encryption } from '@/sync/encryption/encryption';
import { decodeBase64 } from '@/encryption/base64';
import { encryptBlob } from '@/encryption/blob';
import { storage } from './storage';
import { randomUUID } from 'expo-crypto';
import { getOrCreateDeviceId } from './deviceIdentity';
import { claimSessionControl, getSessionControl } from './sessionControlApi';
import { ensureSendControl } from './sendControlLifecycle';
import { buildUserMessageContent } from './sendMessageContent';
import { enqueueUploadedAttachments } from './sendAttachmentApplication';
import { enqueueTextMessage } from './sendTextMessageApplication';
import { resolveSentFrom } from './sendMessagePlatform';
import { completeSendMessage } from './sendMessageCompletion';
import { sessionControlStore } from './sessionControlStore';
import { Platform } from 'react-native';
import { isRunningOnMac } from '@/utils/platform';
import { NormalizedMessage, normalizeRawMessage } from './typesRaw';
import { trackMessageSent } from '@/track';
import type { MessageSentSource } from '@/track';
import { log } from '@/log';
import { systemPrompt } from './prompt/systemPrompt';
import { matchesTakeoverModes, type TakeoverModes } from './sessionModes';
import { resolveSendMessageContext } from './sendMessageContext';
import { OutboxService, type OutboxMessage } from './outboxService';
import { AccountLifecycle } from './accountLifecycle';
import { requestAttachmentUpload, uploadEncryptedAttachment } from './apiAttachments';
import { uploadImageAttachments } from './sendAttachmentUploadApplication';
import { BackgroundSendWatchdog } from './backgroundSendWatchdog';
import { prepareSendMessage } from './sendMessagePreparation';
import { dispatchSendMessage } from './sendMessageDispatch';
import { runSendMessageLifecycle } from './sendMessageLifecycle';
export type SendMessageOptions = {
    takeoverModes?: TakeoverModes;
    onAttachmentFailure?: (index: number) => void;
    displayText?: string;
    fileReferences?: string[];
    images?: Array<{
        data: string;
        mimeType: string;
        name?: string;
        width?: number;
        height?: number;
    }>;
    source?: MessageSentSource;
};

export type SendMessageResult = {
    sent: boolean;
    failedAttachments: number;
    controlDenied?: boolean;
};

type SendContext = {
    accountLifecycle: AccountLifecycle;
    getEncryption: () => Encryption;
    getCredentials: () => AuthCredentials | null;
    enqueueMessages: (sessionId: string, messages: NormalizedMessage[]) => void;
    outbox: OutboxService;
    backgroundSendWatchdog: BackgroundSendWatchdog;
    isActive: () => boolean;
    invalidate: () => void;
    hasPendingOutboxMessages: () => boolean;
};

export async function sendSessionMessage(
    context: SendContext,
    generation: number,
    sessionId: string,
    text: string,
    options?: SendMessageOptions,
): Promise<SendMessageResult> {
    const isCurrent = () => context.accountLifecycle.isCurrent(generation);
    const initialFailureCount = options?.images?.length ?? 0;
    return runSendMessageLifecycle({
        isCurrent,
        prepare: async () => {
            const preparation = await prepareSendMessage({
                initialControl: sessionControlStore.getState().get(sessionId),
                ensureControl: (initial) =>
                    ensureSendControl({
                        initial,
                        getCurrent: () => sessionControlStore.getState().get(sessionId),
                        getRemoteState: () => getSessionControl(sessionId),
                        claimRemote: () => claimSessionControl(sessionId),
                        apply: (state) => sessionControlStore.getState().apply(state),
                        isCurrent,
                    }),
                getEncryption: () => context.getEncryption().getSessionEncryption(sessionId),
                getSession: () => storage.getState().sessions[sessionId],
                initialFailureCount,
                onControlError: (error) => console.warn('Failed to establish session control before sending:', error),
                isCurrent,
            });
            if (preparation.kind === 'control-denied') {
                return {
                    kind: 'failed' as const,
                    result: { sent: false, failedAttachments: 0, controlDenied: true },
                };
            }
            if (preparation.kind === 'missing-encryption') {
                console.error(`Session ${sessionId} not found`);
                return {
                    kind: 'failed' as const,
                    result: { sent: false, failedAttachments: preparation.failedAttachments },
                };
            }
            if (preparation.kind === 'missing-session') {
                console.error(`Session ${sessionId} not found in storage`);
                return {
                    kind: 'failed' as const,
                    result: { sent: false, failedAttachments: preparation.failedAttachments },
                };
            }
            return { kind: 'ready' as const, value: preparation };
        },
        dispatch: async ({ encryption, session }) => {
            const { permissionMode, model, effort, displayText, fileReferences, images, source } =
                resolveSendMessageContext({
                    session: options?.takeoverModes ? { ...session, ...options.takeoverModes } : session,
                    options,
                });
            if (
                options?.takeoverModes &&
                !matchesTakeoverModes(options.takeoverModes, { permissionMode, model, effort })
            ) {
                return { sent: false, failedAttachments: 0 };
            }

            const sentFrom = resolveSentFrom(Platform.OS, Platform.OS === 'ios' && isRunningOnMac());
            const batch: OutboxMessage[] = [];
            const projected: NormalizedMessage[] = [];
            return dispatchSendMessage({
                text,
                images,
                context: {
                    displayText,
                    fileReferences,
                    sentFrom,
                    permissionMode,
                    model,
                    effort,
                    source,
                    metadata: session.metadata,
                },
                uploadAttachments: async (imageInputs) =>
                    context.accountLifecycle.runRequest(generation, async (request) =>
                        uploadImageAttachments({
                            sessionId,
                            images: imageInputs,
                            onFailure: options?.onAttachmentFailure,
                            credentials: context.getCredentials(),
                            blobKey: context.getEncryption().getSessionBlobKey(sessionId),
                            decodeBase64,
                            encryptBlob,
                            requestUpload: requestAttachmentUpload,
                            uploadEncrypted: uploadEncryptedAttachment,
                            logFailure: (message) => {
                                if (message.startsWith('Upload unavailable for session')) {
                                    log.log(`[attachments] ${message}`);
                                } else {
                                    log.log(`[attachments] Image upload failed (${message})`);
                                }
                            },
                            isCurrent,
                            signal: request.signal,
                        }),
                    ),
                enqueueAttachments: (attachments) =>
                    enqueueUploadedAttachments({
                        sessionId,
                        attachments,
                        createId: randomUUID,
                        now: Date.now,
                        encryptRawRecord: (record) => encryption.encryptRawRecord(record),
                        normalizeRawMessage,
                        enqueueMessages: (_id, messages) => projected.push(...messages),
                        enqueueOutbox: (_id, message) => batch.push(message),
                        isCurrent,
                    }),
                buildContent: (context, uploaded) =>
                    buildUserMessageContent({
                        imageReferences: uploaded.map(({ ref, name }) => ({ ref, name })),
                        text,
                        displayText: context.displayText,
                        fileReferences: context.fileReferences,
                        sentFrom: context.sentFrom,
                        turnOriginDevice: getOrCreateDeviceId(),
                        permissionMode: context.permissionMode,
                        model: context.model,
                        effort: context.effort,
                        appendSystemPrompt: systemPrompt,
                    }),
                enqueueText: (content) =>
                    enqueueTextMessage({
                        sessionId,
                        content,
                        createId: randomUUID,
                        now: Date.now,
                        encryptRawRecord: (record) => encryption.encryptRawRecord(record),
                        normalizeRawMessage,
                        enqueueMessages: (_id, messages) => projected.push(...messages),
                        enqueueOutbox: (_id, message) => batch.push(message),
                        isCurrent,
                    }).then(() => undefined),
                complete: () => {
                    context.outbox.enqueueGroup(sessionId, batch);
                    context.enqueueMessages(sessionId, projected);
                    completeSendMessage({
                        source,
                        metadata: session.metadata,
                        track: trackMessageSent,
                        invalidate: () => context.invalidate(),
                        startWatchdog: () =>
                            context.backgroundSendWatchdog.maybeStart({
                                isWeb: Platform.OS === 'web',
                                isActive: context.isActive(),
                                hasPending: context.hasPendingOutboxMessages(),
                            }),
                    });
                },
                isCurrent,
            });
        },
    });
}
