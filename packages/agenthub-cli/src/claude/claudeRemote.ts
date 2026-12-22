import { createHash,randomUUID } from 'node:crypto';
import type { ClaudeRuntime } from '../native/claudeRuntime';
import { reportSchema } from '../native/runtime';
import { elicit } from '../native/interaction';
import { EnhancedMode } from "./loop";
import { query, type QueryOptions, type SDKMessage, type SDKSystemMessage, AbortError, SDKUserMessage } from '@/claude/sdk'
import { mapToClaudeMode } from "./utils/permissionMode";
import { claudeCheckSession } from "./utils/claudeCheckSession";
import { join, resolve } from 'node:path';
import { parseSpecialCommand } from "@/parsers/specialCommands";
import { logger } from "@/lib";
import { PushableAsyncIterable } from "@/utils/PushableAsyncIterable";
import { getProjectPath } from "./utils/path";
import { awaitFileExist } from "@/modules/watcher/awaitFileExist";
import { systemPrompt } from "./utils/systemPrompt";
import { PermissionResult } from "./sdk/types";
import type { JsRuntime } from "./runClaude";
import { fromRateLimitEvent, windowsFromGetUsage, type RateLimitEventInfo, type UnboundRateLimit, type UsageLimitsPatch } from './utils/usageLimits';
import type { UsageLimitWindow } from '@/api/types';

export async function claudeRemote(opts: {

    // Fixed parameters
    sessionId: string | null,
    expectedDesktopId?: string,
    path: string,
    mcpServers?: Record<string, any>,
    claudeEnvVars?: Record<string, string>,
    claudeArgs?: string[],
    allowedTools: string[],
    signal?: AbortSignal,
    canCallTool: (toolName: string, input: unknown, mode: EnhancedMode, options: { signal: AbortSignal; toolUseID: string }) => Promise<PermissionResult>,
    /** Called when the Query object is ready — allows permission handler to call setPermissionMode */
    onQueryReady?: (query: { setPermissionMode: (mode: string) => Promise<void> }) => void,
    /** Path to temporary settings file with SessionStart hook (required for session tracking) */
    hookSettingsPath: string,
    /** JavaScript runtime to use for spawning Claude Code (default: 'node') */
    jsRuntime?: JsRuntime,

    // Dynamic parameters
    nextMessage: () => Promise<{ message: string, mode: EnhancedMode, images?: Array<{ data: string; mimeType: 'image/jpeg' | 'image/png' | 'image/gif' | 'image/webp'; name?: string; width?: number; height?: number }> } | null>,
    runtime?: ClaudeRuntime,
    onReady: (failed:boolean) => void,
    isAborted: (toolCallId: string) => boolean,

    // Callbacks
    onSessionFound: (id: string) => void,
    onThinkingChange?: (thinking: boolean) => void,
    onMessage: (message: SDKMessage) => void,
    onCompletionEvent?: (message: string) => void,
    onSessionReset?: () => void,
    onSDKMetadata?: (metadata: { model?: string; tools?: string[]; slashCommands?: string[]; mcpServers?: { name: string; status: string }[]; skills?: string[] }) => void,
    onUsageLimits?: (patch: UsageLimitsPatch) => void
}) {

    // Check if session is valid
    let startFrom = opts.sessionId;
    if (opts.sessionId && !claudeCheckSession(opts.sessionId, opts.path, opts.claudeEnvVars)) {
        startFrom = null;
    }
    
    // Extract --resume from claudeArgs if present (for first spawn)
    if (!startFrom && opts.claudeArgs) {
        for (let i = 0; i < opts.claudeArgs.length; i++) {
            if (opts.claudeArgs[i] === '--resume') {
                // Check if next arg exists and looks like a session ID
                if (i + 1 < opts.claudeArgs.length) {
                    const nextArg = opts.claudeArgs[i + 1];
                    // If next arg doesn't start with dash and contains dashes, it's likely a UUID
                    if (!nextArg.startsWith('-') && nextArg.includes('-')) {
                        startFrom = nextArg;
                        logger.debug(`[claudeRemote] Found --resume with session ID: ${startFrom}`);
                        break;
                    } else {
                        // Just --resume without UUID - SDK doesn't support this
                        logger.debug('[claudeRemote] Found --resume without session ID - not supported in remote mode');
                        break;
                    }
                } else {
                    // --resume at end of args - SDK doesn't support this
                    logger.debug('[claudeRemote] Found --resume without session ID - not supported in remote mode');
                    break;
                }
            }
        }
    }

    let expectedId = opts.expectedDesktopId;
    if (expectedId) {
        if (startFrom && startFrom !== expectedId) throw new Error('Claude resume target changed');
        startFrom = expectedId;
    }
    const pluginDirs: string[] = [];
    const args = opts.claudeArgs ?? [];
    for (let i = 0; i < args.length && args[i] !== '--'; i++) {
        const arg = args[i];
        if (arg !== '--plugin-dir' && !arg.startsWith('--plugin-dir=')) continue;
        const directory = arg === '--plugin-dir' ? args[++i] : arg.slice('--plugin-dir='.length);
        if (!directory || directory.startsWith('-')) throw new Error('Missing --plugin-dir path');
        pluginDirs.push(resolve(opts.path, directory));
    }

    // Get initial message
    const initial = await opts.nextMessage();
    if (!initial) { // No initial message - exit
        return;
    }

    // Handle special commands
    const specialCommand = parseSpecialCommand(initial.message);

    // Handle /clear command
    if (specialCommand.type === 'clear') {
        if (opts.onCompletionEvent) {
            opts.onCompletionEvent('Context was reset');
        }
        if (opts.onSessionReset) {
            opts.onSessionReset();
        }
        return;
    }

    // Handle /compact command
    let isCompactCommand = false;
    if (specialCommand.type === 'compact') {
        logger.debug('[claudeRemote] /compact command detected - will process as normal but with compaction behavior');
        isCompactCommand = true;
        if (opts.onCompletionEvent) {
            opts.onCompletionEvent('Compaction started');
        }
    }

    // Prepare SDK options
    let mode = initial.mode;
    const config=opts.runtime?.config;
    opts.runtime?.patch({requestedModel:mode.model??'default'});
    const sdkOptions: QueryOptions = {
        agent:config?.agent, maxBudgetUsd:config?.maxBudgetUsd,maxTurns:config?.maxTurns,
        outputSchema:config?.report?reportSchema(config.report):undefined,
        includePartialMessages:!!opts.runtime,
        onInteraction:async (request,id,signal)=>{
            if(request.subtype==='request_user_dialog'){
                opts.runtime?.patch({notice:'当前设备不支持此类 Claude 对话框，已取消。'});
                return {behavior:'cancelled'};
            }
            if(request.mode==='url')opts.runtime?.patch({notice:'请在本机完成 MCP 认证。'});
            const result=await elicit(request,async questions=>{
                opts.runtime?.interaction(id,'input');
                const answer=await opts.canCallTool('AskUserQuestion',{questions},mode,{toolUseID:'form:'+id,signal})
                    .finally(()=>opts.runtime?.interaction(id));
                return answer.behavior==='allow'?answer.updatedInput.answers as Record<string,string>:undefined;
            });
            return result.action==='accept'?result:{action:'decline'};
        },
        cwd: opts.path,
        env: opts.claudeEnvVars,
        pluginDirs,
        resume: startFrom ?? undefined,
        mcpServers: opts.mcpServers,
        permissionMode: mapToClaudeMode(initial.mode.permissionMode),
        model: initial.mode.model,
        effort: initial.mode.effort,
        fallbackModel: initial.mode.fallbackModel,
        customSystemPrompt: initial.mode.customSystemPrompt ? initial.mode.customSystemPrompt + '\n\n' + systemPrompt : undefined,
        appendSystemPrompt: initial.mode.appendSystemPrompt ? initial.mode.appendSystemPrompt + '\n\n' + systemPrompt : systemPrompt,
        allowedTools: initial.mode.allowedTools ? initial.mode.allowedTools.concat(opts.allowedTools) : opts.allowedTools,
        disallowedTools: initial.mode.disallowedTools,
        canCallTool: async (toolName: string, input: unknown, options: { signal: AbortSignal; toolUseID: string }) => {
            opts.runtime?.interaction(options.toolUseID,toolName==='AskUserQuestion'?'input':'approval');
            try {return await opts.canCallTool(toolName, input, mode, options);}
            finally {opts.runtime?.interaction(options.toolUseID);}
        },
        abort: opts.signal,
        settingsPath: opts.hookSettingsPath,
    }

    // Track thinking state
    let thinking = false;
    const updateThinking = (newThinking: boolean) => {
        if (thinking !== newThinking) {
            thinking = newThinking;
            logger.debug(`[claudeRemote] Thinking state changed to: ${thinking}`);
            if (opts.onThinkingChange) {
                opts.onThinkingChange(thinking);
            }
        }
    };

    // Push initial message
    const messages = new PushableAsyncIterable<SDKUserMessage>();
    const submittedIds = new Set<string>();
    const stamp=(input:EnhancedMode)=>{
        const key=input.localKey;
        const hex=key?createHash('sha256').update(key).digest('hex'):null;
        const uuid=hex?[hex.slice(0,8),hex.slice(8,12),'5'+hex.slice(13,16),'8'+hex.slice(17,20),hex.slice(20,32)].join('-'):randomUUID();
        submittedIds.add(uuid);
        opts.runtime?.input(uuid,key);
        return uuid;
    };
    messages.push({
        uuid:stamp(initial.mode),
        type: 'user',
        parent_tool_use_id: null,
        message: {
            role: 'user',
            content: initial.images && initial.images.length > 0
                ? [
                    { type: 'text' as const, text: initial.message },
                    ...initial.images.map(img => ({
                        type: 'image' as const,
                        source: {
                            type: 'base64' as const,
                            media_type: img.mimeType,
                            data: img.data,
                        }
                    }))
                ]
                : initial.message,
        },
    });

    // Start the loop
    const response = query({
        prompt: messages,
        options: sdkOptions,
    });

    if(opts.runtime)void opts.runtime.start(response).catch(()=>opts.runtime?.patch({notice:'Claude 能力探测失败，继续使用基础会话。'}));

    // Expose query control methods to permission handler
    if (opts.onQueryReady) {
        opts.onQueryReady({
            setPermissionMode: (mode: string) => response.setPermissionMode(mode as any),
        });
    }

    const pendingUsageWindows = new Map<string, UsageLimitWindow>();
    let pendingUnbound: UnboundRateLimit | null = null;
    let usageSeeded = false;
    let lastUsageSignature: string | null = null;
    let lastUsageEmittedAt = 0;
    const usageRefreshIntervalMs = 5 * 60_000;
    const flushUsageLimits = async () => {
        if (!opts.onUsageLimits) return;
        let replace = false;
        if (!usageSeeded) {
            usageSeeded = true;
            const usageFunction = (response as any).usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET;
            if (typeof usageFunction === 'function') {
                try {
                    const usage = await usageFunction.call(response);
                    if (usage?.rate_limits_available && usage.rate_limits) {
                        for (const snapshotWindow of windowsFromGetUsage(usage.rate_limits)) {
                            const pendingWindow = pendingUsageWindows.get(snapshotWindow.id);
                            if (!pendingWindow) {
                                pendingUsageWindows.set(snapshotWindow.id, snapshotWindow);
                            } else if (pendingWindow.utilization == null) {
                                pendingUsageWindows.set(snapshotWindow.id, {
                                    ...pendingWindow,
                                    utilization: snapshotWindow.utilization,
                                    resetsAt: pendingWindow.resetsAt ?? snapshotWindow.resetsAt,
                                });
                            }
                        }
                        replace = true;
                    }
                } catch (error) {
                    logger.debug('[claudeRemote] usage seed failed (ignored)', error);
                }
            }
        }
        if (pendingUsageWindows.size === 0 && !pendingUnbound) return;
        const patch: UsageLimitsPatch = {
            capturedAt: Date.now(),
            windows: [...pendingUsageWindows.values()],
            unbound: pendingUnbound ?? undefined,
            replace: replace || undefined,
        };
        pendingUsageWindows.clear();
        pendingUnbound = null;
        const signature = JSON.stringify([patch.windows, patch.unbound ?? null]);
        if (signature === lastUsageSignature && Date.now() - lastUsageEmittedAt < usageRefreshIntervalMs) return;
        lastUsageSignature = signature;
        lastUsageEmittedAt = Date.now();
        opts.onUsageLimits(patch);
    };
    let usageFlushChain = Promise.resolve();
    const scheduleUsageFlush = () => {
        usageFlushChain = usageFlushChain.then(flushUsageLimits).catch((error) => {
            logger.debug('[claudeRemote] usage flush failed (ignored)', error);
        });
    };

    updateThinking(true);
    try {
        logger.debug(`[claudeRemote] Starting to iterate over response`);

        for await (const message of response) {
            if (expectedId && message.type === 'system' && message.subtype === 'init') {
                if ((message as SDKSystemMessage).session_id !== expectedId) {
                    throw new Error('Claude resumed a different desktop session');
                }
                expectedId = undefined;
            }
            opts.runtime?.event(message);
            // --replay-user-messages acknowledges an already published input.
            // Keep the delivery event above, but don't publish it as a second user turn.
            if (message.type === 'user' && message.isReplay === true && !message.parent_tool_use_id &&
                typeof message.uuid === 'string' && submittedIds.has(message.uuid)) {
                const content = (message as SDKUserMessage).message?.content;
                if (typeof content === 'string' ||
                    (Array.isArray(content) && content.every(block => block.type === 'text' || block.type === 'image'))) {
                    continue;
                }
            }
            if(message.type==='stream_event')continue;
            logger.debug(`[claudeRemote] Message ${message.type}`);

            // Handle messages
            opts.onMessage(message);

            // Handle special system messages
            if (message.type === 'system' && message.subtype === 'init') {
                // Start thinking when session initializes
                updateThinking(true);

                const systemInit = message as SDKSystemMessage;

                // Session id is still in memory, wait until session file is written to disk
                // Start a watcher for to detect the session id
                // Emit SDK metadata (tools, slash commands) from init message
                if (opts.onSDKMetadata) {
                    opts.onSDKMetadata({
                        model: systemInit.model,
                        tools: systemInit.tools,
                        slashCommands: systemInit.slash_commands,
                        mcpServers: systemInit.mcp_servers?.map(s => ({ name: s.name, status: s.status })),
                        skills: systemInit.skills,
                    });
                }

                // Session id is still in memory, wait until session file is written to disk
                // Start a watcher for to detect the session id
                if (systemInit.session_id) {
                    logger.debug(`[claudeRemote] Waiting for session file to be written to disk: ${systemInit.session_id}`);
                    const projectDir = getProjectPath(opts.path, opts.claudeEnvVars);
                    const found = await awaitFileExist(join(projectDir, `${systemInit.session_id}.jsonl`));
                    logger.debug(`[claudeRemote] Session file found: ${systemInit.session_id} ${found}`);
                    opts.onSessionFound(systemInit.session_id);
                }
            }

            // Handle result messages
            if (message.type === 'rate_limit_event') {
                const info = (message as { rate_limit_info?: RateLimitEventInfo }).rate_limit_info;
                if (info) {
                    const normalized = fromRateLimitEvent(info);
                    if (normalized.window) pendingUsageWindows.set(normalized.window.id, normalized.window);
                    if (normalized.unbound) pendingUnbound = normalized.unbound;
                }
            }

            if (message.type === 'result') {
                updateThinking(false);
                logger.debug('[claudeRemote] Result received');
                scheduleUsageFlush();

                // Send completion messages
                if (isCompactCommand) {
                    logger.debug('[claudeRemote] Compaction completed');
                    if (opts.onCompletionEvent) {
                        opts.onCompletionEvent('Compaction completed');
                    }
                    isCompactCommand = false;
                }

                // Send ready event
                opts.onReady(message.is_error===true || String(message.subtype).startsWith("error"));

                // Wait for next user message without blocking the message loop.
                // Background task messages (task_started, task_progress, task_notification)
                // continue flowing through while we wait for user input.
                opts.nextMessage().then((next) => {
                    if (!next) {
                        messages.end();
                    } else {
                        mode = next.mode;
                        const content = next.images && next.images.length > 0
                            ? [
                                { type: 'text' as const, text: next.message },
                                ...next.images.map(img => ({
                                    type: 'image' as const,
                                    source: {
                                        type: 'base64' as const,
                                        media_type: img.mimeType,
                                        data: img.data,
                                    }
                                }))
                            ]
                            : next.message;
                        updateThinking(true);
                        messages.push({ uuid:stamp(next.mode), type: 'user', parent_tool_use_id: null, message: { role: 'user', content } });
                    }
                }).catch(() => {
                    messages.end();
                });
            }

            // Handle tool result
            if (message.type === 'user') {
                const msg = message as SDKUserMessage;
                if (msg.message.role === 'user' && Array.isArray(msg.message.content)) {
                    for (let c of msg.message.content) {
                        if (c.type === 'tool_result' && c.tool_use_id && opts.isAborted(c.tool_use_id)) {
                            logger.debug('[claudeRemote] Tool aborted, exiting claudeRemote');
                            return;
                        }
                    }
                }
            }
        }
    } catch (e) {
        if (e instanceof AbortError) {
            logger.debug(`[claudeRemote] Aborted`);
            // Ignore
        } else {
            throw e;
        }
    } finally {
        messages.end();
        updateThinking(false);
    }
}
