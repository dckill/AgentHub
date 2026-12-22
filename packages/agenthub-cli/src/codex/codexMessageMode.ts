import { logger } from '@/ui/logger';
import type { PermissionMode,UserMessage } from '@/api/types';

// Valid Codex permission modes from remote messages. Matches the modes
// the mobile UI exposes for Codex sessions (see modelModeOptions.ts:
// getCodexPermissionModes). Anything outside this set is silently ignored — the
// previous code blindly cast `message.meta.permissionMode as PermissionMode`
// at runtime, meaning a crafted value like `'totally_unsafe'` would be
// accepted and then fall through to the `default` branch in
// resolveCodexExecutionPolicy() — or worse, an attacker-chosen valid value
// could escalate sandbox scope (issue #1092).
const VALID_REMOTE_PERMISSION_MODES: readonly PermissionMode[] = [
    'default',
    'read-only',
    'safe-yolo',
    'yolo',
];

export function createCodexMessageMode(initialPermissionMode?: PermissionMode, initialModel?: string) {
    let currentPermissionMode = initialPermissionMode;
    let currentModel = initialModel;
    let currentEffort: string | undefined;
    let currentAppendSystemPrompt: string | undefined;
    function resolve(message: UserMessage) {
        // Resolve permission mode (validate against Codex-native modes)
        let messagePermissionMode = currentPermissionMode;
        if (message.meta?.permissionMode) {
            const incoming = message.meta.permissionMode as PermissionMode;
            if (VALID_REMOTE_PERMISSION_MODES.includes(incoming)) {
                messagePermissionMode = incoming;
                currentPermissionMode = messagePermissionMode;
                logger.debug(`[Codex] Permission mode updated from user message to: ${currentPermissionMode}`);
            } else {
                logger.debug(`[Codex] Ignoring invalid permission mode from user message: ${String(message.meta.permissionMode)}`);
            }
        } else {
            logger.debug(`[Codex] User message received with no permission mode override, using current: ${currentPermissionMode ?? 'default (effective)'}`);
        }

        // Resolve model; explicit null resets to default (undefined)
        let messageModel = currentModel;
        if (message.meta?.hasOwnProperty('model')) {
            messageModel = message.meta.model || undefined;
            currentModel = messageModel;
            logger.debug(`[Codex] Model updated from user message: ${messageModel || 'reset to default'}`);
        } else {
            logger.debug(`[Codex] User message received with no model override, using current: ${currentModel || 'default'}`);
        }

        let messageEffort = currentEffort;
        if (message.meta?.hasOwnProperty('effort')) {
            messageEffort = message.meta.effort || undefined;
            currentEffort = messageEffort;
            logger.debug(`[Codex] Reasoning effort updated from user message: ${messageEffort || 'reset to default'}`);
        }

        let messageAppendSystemPrompt = currentAppendSystemPrompt;
        if (message.meta?.hasOwnProperty('appendSystemPrompt')) {
            messageAppendSystemPrompt = message.meta.appendSystemPrompt || undefined;
            currentAppendSystemPrompt = messageAppendSystemPrompt;
        }

        return  {
            permissionMode: messagePermissionMode || 'default',
            model: messageModel,
            effort: messageEffort,
            clientUserMessageId: message.localKey,
            appendSystemPrompt: messageAppendSystemPrompt,
            images: message.meta?.images,
        };
    }
    return {
        resolve,
        get permissionMode() { return currentPermissionMode; },
        get model() { return currentModel; },
    };
}
