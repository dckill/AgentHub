import { compressFileResponse } from './fileCompression';
import { RpcRejected } from './RpcRejected';
/**
 * Generic RPC handler manager for session and machine clients
 * Manages RPC method registration, encryption/decryption, and handler execution
 */

import { logger as defaultLogger } from '@/ui/logger';
import { decodeBase64, encodeBase64, encrypt, decrypt } from '@/api/encryption';
import {
    RpcHandler,
    RpcHandlerMap,
    RpcRequest,
    RpcHandlerConfig,
} from './types';
import { Socket } from 'socket.io-client';
import {
    createRpcFailure,
    getRpcMethodSchema,
    getRpcRoute,
    isLegacyRpcReadCompatibleMethod,
    isRpcMethodReplayProtected,
    parseRpcRequest,
    parseRpcRequestEnvelopeWire,
    parseRpcResponse,
    RPC_DEFAULT_TTL_MS,
    RPC_TRANSPORT_RESULT_UNKNOWN,
    serializeRpcResponseEnvelope,
} from '@artsum/agenthub-wire';
import type { RpcRequestEnvelope } from '@artsum/agenthub-wire';
import { RpcReplayStore } from './RpcReplayStore';

const MAX_REPLAY_ENTRIES = 2_048;

type ReplayEntry = {
    signature: string;
    expiresAt: number;
    response: Promise<string>;
};

export class RpcHandlerManager {
    private handlers: RpcHandlerMap = new Map();
    private readonly scopePrefix: string;
    private readonly encryptionKey: Uint8Array;
    private readonly encryptionVariant: 'legacy' | 'dataKey';
    private readonly logger: (message: string, data?: any) => void;
    private readonly replayEntries = new Map<string, ReplayEntry>();
    private readonly replayStore: RpcReplayStore | null;
    private readonly authorizeEnvelope: RpcHandlerConfig['authorizeEnvelope'];
    private socket: Socket | null = null;

    constructor(config: RpcHandlerConfig) {
        this.scopePrefix = config.scopePrefix;
        this.encryptionKey = config.encryptionKey;
        this.encryptionVariant = config.encryptionVariant;
        this.logger = config.logger || ((msg, data) => defaultLogger.debug(msg, data));
        this.replayStore = config.replayProtectionRoot
            ? new RpcReplayStore(config.replayProtectionRoot, config.scopePrefix, config.encryptionKey)
            : null;
        this.authorizeEnvelope = config.authorizeEnvelope;
    }

    /**
     * Register an RPC handler for a specific method
     * @param method - The method name (without prefix)
     * @param handler - The handler function
     */
    registerHandler<TRequest = any, TResponse = any>(
        method: string,
        handler: RpcHandler<TRequest, TResponse>
    ): void {
        this.handlers.set(method, handler);

        if (this.socket) {
            this.registerMethodRoutes(this.socket, method);
        }
    }

    unregisterHandler(method: string): void {
        this.handlers.delete(method);

        if (this.socket) {
            this.socket.emit('rpc-unregister', { method: getRpcRoute(this.scopePrefix, method) });
            if (isLegacyRpcReadCompatibleMethod(method)) {
                this.socket.emit('rpc-unregister', { method: this.getLegacyRoute(method) });
            }
        }
    }

    /**
     * Handle an incoming RPC request
     * @param request - The RPC request data
     * @param callback - The response callback
     */
    async handleRequest(
        request: RpcRequest,
    ): Promise<any> {
        let decrypted: unknown;
        try {
            decrypted = decrypt(this.encryptionKey, this.encryptionVariant, decodeBase64(request.params));
        } catch (error) {
            this.logger('[RPC] [ERROR] Unable to decrypt request', { error });
            return this.encryptPayload(createRpcFailure('INVALID_REQUEST', 'Invalid encrypted RPC request'));
        }

        let envelope: RpcRequestEnvelope;
        try {
            envelope = parseRpcRequestEnvelopeWire(decrypted);
        } catch (error) {
            if (Array.isArray(decrypted)) {
                this.logger('[RPC] [ERROR] Malformed secure RPC tuple', { error });
                return this.encryptPayload(createRpcFailure('INVALID_REQUEST', 'Malformed authenticated RPC envelope'));
            }
            return this.handleLegacyRequest(request, decrypted);
        }

        if (
            envelope.scope !== this.scopePrefix
            || request.method !== getRpcRoute(envelope.scope, envelope.method)
            || !getRpcMethodSchema(envelope.method)
        ) {
            this.logger('[RPC] [ERROR] Authenticated route mismatch', {
                outerMethod: request.method,
                envelopeScope: envelope.scope,
                envelopeMethod: envelope.method,
            });
            return this.encryptSecureResponse(
                envelope,
                createRpcFailure('INVALID_REQUEST', 'Authenticated RPC route does not match transport route'),
            );
        }

        try {
            return await this.handleAuthenticatedRequest(request, envelope);
        } catch (error) {
            this.logger('[RPC] [ERROR] Authenticated RPC result is unknown', {
                method: request.method,
                requestId: envelope.requestId,
                error,
            });
            return RPC_TRANSPORT_RESULT_UNKNOWN;
        }
    }

    private async handleAuthenticatedRequest(request: RpcRequest, envelope: RpcRequestEnvelope): Promise<string> {
        const signature = JSON.stringify(envelope);
        if (isRpcMethodReplayProtected(envelope.method)) {
            if (!this.replayStore) {
                return this.handleInMemoryReplay(request, envelope, signature);
            }
            const claim = await this.replayStore.claim(
                envelope.requestId,
                signature,
                envelope.issuedAt,
            );
            if (claim.state === 'completed') {
                const payload = decrypt(
                    this.encryptionKey,
                    this.encryptionVariant,
                    decodeBase64(claim.encryptedResult),
                );
                return this.encryptSecureResponse(envelope, payload);
            }
            if (claim.state === 'conflict') {
                return this.encryptSecureResponse(
                    envelope,
                    createRpcFailure('INVALID_REQUEST', 'RPC requestId was reused with different content'),
                );
            }
            if (claim.state === 'unknown' || claim.state === 'capacity') {
                return this.encryptSecureResponse(envelope, createRpcFailure(
                    'RESULT_UNKNOWN',
                    claim.state === 'capacity'
                        ? 'RPC replay protection capacity is temporarily exhausted'
                        : claim.reason,
                ));
            }

            const payload = await this.executeHandler(request, envelope);
            const encryptedResult = this.encryptPayload(payload);
            if (!this.replayStore.complete(envelope.requestId, signature, envelope.issuedAt, encryptedResult)) {
                return RPC_TRANSPORT_RESULT_UNKNOWN;
            }
            return this.encryptSecureResponse(envelope, payload);
        }

        return this.handleInMemoryReplay(request, envelope, signature);
    }

    private async handleInMemoryReplay(
        request: RpcRequest,
        envelope: RpcRequestEnvelope,
        signature: string,
    ): Promise<string> {
        this.pruneReplayEntries();
        const existing = this.replayEntries.get(envelope.requestId);
        if (existing) {
            if (existing.signature === signature) {
                this.logger('[RPC] Returning cached response for replayed request', {
                    method: request.method,
                    requestId: envelope.requestId,
                });
                return existing.response;
            }
            return this.encryptSecureResponse(
                envelope,
                createRpcFailure('INVALID_REQUEST', 'RPC requestId was reused with different content'),
            );
        }

        if (this.replayEntries.size >= MAX_REPLAY_ENTRIES) {
            return this.encryptSecureResponse(
                envelope,
                createRpcFailure('INVALID_REQUEST', 'RPC replay protection capacity is temporarily exhausted'),
            );
        }

        const response = this.executeHandler(request, envelope)
            .then((payload) => this.encryptSecureResponse(envelope, payload));
        this.replayEntries.set(envelope.requestId, {
            signature,
            expiresAt: envelope.expiresAt,
            response,
        });
        return response;
    }

    private async executeHandler(request: RpcRequest, envelope: RpcRequestEnvelope): Promise<unknown> {
        const handler = this.handlers.get(envelope.method);
        if (!handler) {
            return createRpcFailure('METHOD_NOT_FOUND', 'Method not found');
        }

        let validatedParams: unknown;
        try {
            validatedParams = parseRpcRequest(envelope.method, envelope.payload);
        } catch (error) {
            this.logger('[RPC] [ERROR] Invalid request', { method: envelope.method, error });
            return createRpcFailure('INVALID_REQUEST', `Invalid RPC request: ${envelope.method}`);
        }

        if (this.authorizeEnvelope) {
            try {
                const authorized = await this.authorizeEnvelope(envelope);
                if (authorized === false) {
                    return createRpcFailure('CONTROL_DENIED', 'RPC session-control fence rejected the request');
                }
            } catch (error) {
                this.logger('[RPC] [ERROR] Session-control authorization failed closed', {
                    method: envelope.method,
                    requestId: envelope.requestId,
                    error,
                });
                return createRpcFailure('CONTROL_DENIED', 'RPC session-control fence could not authorize the request');
            }
        }

        if (envelope.expiresAt < Date.now()) {
            return createRpcFailure('EXPIRED', 'RPC request expired before handler execution');
        }

        try {
            this.logger('[RPC] Calling handler', { method: request.method, requestId: envelope.requestId });
            // Native actions can be deferred until another turn finishes.
            // Keep the authenticated caller in the closure, never in the payload.
            const reauthorize = async () => {
                if (Date.now() > envelope.expiresAt || !this.authorizeEnvelope) return false;
                try {
                    const allowed = await this.authorizeEnvelope(envelope);
                    return allowed !== false && Date.now() <= envelope.expiresAt;
                } catch { return false; }
            };
            const result = envelope.method === 'native-action'
                ? await handler(validatedParams, reauthorize)
                : await handler(validatedParams);
            const normalizedResult = result === undefined ? null : result;
            try {
                return compressFileResponse(envelope.method, validatedParams, parseRpcResponse(envelope.method, normalizedResult));
            } catch (error) {
                this.logger('[RPC] [ERROR] Invalid response', { method: envelope.method, error });
                return isRpcMethodReplayProtected(envelope.method)
                    ? createRpcFailure('RESULT_UNKNOWN', `RPC handler completed with an invalid result: ${envelope.method}`)
                    : createRpcFailure('INVALID_RESPONSE', `Invalid RPC response: ${envelope.method}`);
            }
        } catch (error) {
            if (error instanceof RpcRejected) return createRpcFailure('INVALID_REQUEST', error.message);
            this.logger('[RPC] [ERROR] Error handling request', { error });
            if (isRpcMethodReplayProtected(envelope.method)) {
                return createRpcFailure('RESULT_UNKNOWN', `RPC handler outcome is unknown: ${envelope.method}`);
            }
            return createRpcFailure(
                'INTERNAL_ERROR',
                error instanceof Error ? error.message : 'Unknown error',
            );
        }
    }

    private async handleLegacyRequest(request: RpcRequest, decryptedParams: unknown): Promise<string> {
        const method = request.method.startsWith(`${this.scopePrefix}:`)
            ? request.method.slice(this.scopePrefix.length + 1)
            : request.method;
        if (request.method !== `${this.scopePrefix}:${method}` || !isLegacyRpcReadCompatibleMethod(method)) {
            this.logger('[RPC] [ERROR] Rejected unsafe legacy RPC request', { method: request.method });
            return this.encryptPayload(createRpcFailure(
                'INVALID_REQUEST',
                `Authenticated RPC envelope required for method: ${method}`,
            ));
        }

        const handler = this.handlers.get(method);
        if (!handler) {
            return this.encryptPayload(createRpcFailure('METHOD_NOT_FOUND', 'Method not found'));
        }
        try {
            const validatedParams = parseRpcRequest(method, decryptedParams);
            const result = await handler(validatedParams);
            const validatedResult = parseRpcResponse(method, result === undefined ? null : result);
            return this.encryptPayload(validatedResult);
        } catch (error) {
            this.logger('[RPC] [ERROR] Invalid legacy RPC request or response', { method, error });
            return this.encryptPayload(createRpcFailure('INVALID_REQUEST', `Invalid RPC request: ${method}`));
        }
    }

    private encryptSecureResponse(request: RpcRequestEnvelope, payload: unknown): string {
        const issuedAt = Date.now();
        return this.encryptPayload(serializeRpcResponseEnvelope({
            scope: request.scope,
            method: request.method,
            requestId: request.requestId,
            issuedAt,
            expiresAt: issuedAt + RPC_DEFAULT_TTL_MS,
            payload,
        }));
    }

    private encryptPayload(payload: unknown): string {
        return encodeBase64(encrypt(this.encryptionKey, this.encryptionVariant, payload));
    }

    private pruneReplayEntries(now = Date.now()): void {
        for (const [requestId, entry] of this.replayEntries) {
            if (entry.expiresAt < now) {
                this.replayEntries.delete(requestId);
            }
        }
    }

    onSocketConnect(socket: Socket): void {
        this.socket = socket;
        for (const method of this.handlers.keys()) {
            this.registerMethodRoutes(socket, method);
        }
    }

    onSocketDisconnect(): void {
        this.socket = null;
    }

    /**
     * Get the number of registered handlers
     */
    getHandlerCount(): number {
        return this.handlers.size;
    }

    /**
     * Check if a handler is registered
     * @param method - The method name (without prefix)
     */
    hasHandler(method: string): boolean {
        return this.handlers.has(method);
    }

    /**
     * Clear all handlers
     */
    clearHandlers(): void {
        this.handlers.clear();
        this.logger('Cleared all RPC handlers');
    }

    /**
     * Get the prefixed method name
     * @param method - The method name
     */
    private getLegacyRoute(method: string): string {
        return `${this.scopePrefix}:${method}`;
    }

    private registerMethodRoutes(socket: Socket, method: string): void {
        socket.emit('rpc-register', { method: getRpcRoute(this.scopePrefix, method) });
        if (isLegacyRpcReadCompatibleMethod(method)) {
            socket.emit('rpc-register', { method: this.getLegacyRoute(method) });
        }
    }
}

/**
 * Factory function to create an RPC handler manager
 */
export function createRpcHandlerManager(config: RpcHandlerConfig): RpcHandlerManager {
    return new RpcHandlerManager(config);
}
