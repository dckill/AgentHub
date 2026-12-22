import { hashObject } from '@/utils/deterministicJson';
import type { EnhancedMode } from './loop';

export function buildClaudeMessageModeHash(mode: EnhancedMode): string {
    return hashObject({
        isPlan: mode.permissionMode === 'plan',
        model: mode.model,
        effort: mode.effort,
        fallbackModel: mode.fallbackModel,
        customSystemPrompt: mode.customSystemPrompt,
        appendSystemPrompt: mode.appendSystemPrompt,
        allowedTools: mode.allowedTools,
        disallowedTools: mode.disallowedTools,
    });
}
