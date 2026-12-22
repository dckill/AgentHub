import { supportedAgentSchema, type SupportedAgent } from '@artsum/agenthub-wire';

export const SUPPORTED_CLIENT_AGENTS = supportedAgentSchema.options;
export type SupportedClientAgent = SupportedAgent;
export type LegacyClientAgent = 'gemini' | 'openclaw';
export type ClientAgent = SupportedClientAgent | LegacyClientAgent;

export const CLIENT_AGENT_LABELS: Record<SupportedClientAgent, string> = {
    claude: 'Claude Code',
    codex: 'Codex',
};

export function isSupportedClientAgent(agent: string | null | undefined): agent is SupportedClientAgent {
    return supportedAgentSchema.safeParse(agent).success;
}

export function coerceSupportedClientAgent(agent: string | null | undefined): SupportedClientAgent {
    return isSupportedClientAgent(agent) ? agent : 'claude';
}
