/**
 * Common RPC types and interfaces for both session and machine clients
 */

/**
 * Generic RPC handler function type
 * @template TRequest - The request data type
 * @template TResponse - The response data type
 */
import type { RpcRequestEnvelope } from '@artsum/agenthub-wire';

export type RpcHandler<TRequest = any, TResponse = any> = (
    data: TRequest,
    reauthorize?: () => Promise<boolean>
) => TResponse | Promise<TResponse>;

/**
 * Map of method names to their handlers
 */
export type RpcHandlerMap = Map<string, RpcHandler>;

/**
 * RPC request data from server
 */
export interface RpcRequest {
    method: string;
    params: string; // Base64 encoded encrypted params
}

/**
 * RPC response callback
 */
export type RpcResponseCallback = (response: string) => void;

/**
 * Configuration for RPC handler manager
 */
export interface RpcHandlerConfig {
    scopePrefix: string;
    encryptionKey: Uint8Array;
    encryptionVariant: 'legacy' | 'dataKey';
    /** Durable replay claims. Production clients must provide this private directory. */
    replayProtectionRoot?: string;
    /** Optional session-control fencing. Omit for machine-scoped managers. */
    authorizeEnvelope?: (envelope: RpcRequestEnvelope) => boolean | void | Promise<boolean | void>;
    logger?: (message: string, data?: any) => void;
}

/**
 * Result of RPC handler execution
 */
export type RpcHandlerResult<T = any> =
    | { success: true; data: T }
    | { success: false; error: string };
