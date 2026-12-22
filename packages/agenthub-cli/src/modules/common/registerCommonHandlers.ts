import { projectFileListing } from '@artsum/agenthub-wire';
import { SafeFileIO } from './safeFileIO';
import { logger } from '@/ui/logger';
import { exec, execFile, ExecOptions } from 'child_process';
import { promisify } from 'util';
import { run as runRipgrep } from '@/modules/ripgrep/index';
import { run as runDifftastic } from '@/modules/difftastic/index';
import { RpcHandlerManager } from '../../api/rpc/RpcHandlerManager';
import { validatePath } from './pathSecurity';
import type {
    SupportedAgent,
    RpcCreateDirectoryRequest as CreateDirectoryRequest,
    RpcCreateDirectoryResponse as CreateDirectoryResponse,
    RpcDeleteFileRequest as DeleteFileRequest,
    RpcDeleteFileResponse as DeleteFileResponse,
    RpcGetDirectoryTreeRequest as GetDirectoryTreeRequest,
    RpcGetDirectoryTreeResponse as GetDirectoryTreeResponse,
    RpcListDirectoryRequest as ListDirectoryRequest,
    RpcListDirectoryResponse as ListDirectoryResponse,
    RpcReadFileRequest as ReadFileRequest,
    RpcReadFileResponse as ReadFileResponse,
    RpcRipgrepRequest as RipgrepRequest,
    RpcRipgrepResponse as RipgrepResponse,
    RpcWriteFileRequest as WriteFileRequest,
    RpcWriteFileResponse as WriteFileResponse,
} from '@artsum/agenthub-wire';

const execAsync = promisify(exec);
const execFileAsync = promisify(execFile);

interface BashRequest {
    command: string;
    cwd?: string;
    timeout?: number; // timeout in milliseconds
}

interface BashResponse {
    success: boolean;
    stdout?: string;
    stderr?: string;
    exitCode?: number;
    error?: string;
}

interface StructuredExecRequest {
    executable: string;
    args: string[];
    cwd?: string;
    timeout?: number;
}

interface DifftasticRequest {
    args: string[];
    cwd?: string;
}

interface DifftasticResponse {
    success: boolean;
    exitCode?: number;
    stdout?: string;
    stderr?: string;
    error?: string;
}

/*
 * Spawn Session Options and Result
 * This rpc type is used by the daemon, all other RPCs here are for sessions
*/

export interface SpawnSessionOptions {
    machineId?: string;
    directory: string;
    sessionId?: string;
    approvedNewDirectoryCreation?: boolean;
    agent?: SupportedAgent;
    permissionMode?: string;
    model?: string;
    environmentVariables?: Record<string, string>;
    token?: string;
    resumeClaudeSessionId?: string;
    resumeCodexThreadId?: string;
    officialMirrorClaudeSessionId?: string;
    officialMirrorCodexThreadId?: string;
    parentSessionId?: string;
    forkedFromMessageId?: string;
    isSideChat?: boolean;
}

export type SpawnSessionResult =
    | { type: 'success'; sessionId: string }
    | { type: 'requestToApproveDirectoryCreation'; directory: string }
    | { type: 'error'; errorMessage: string };

/**
 * Register all RPC handlers with the session
 * @param rpcHandlerManager The RPC handler manager to register handlers on
 * @param workingDirectory The working directory for path validation
 * @param restrictPaths When false, allows access to any path the user can read (used for machine-level handlers)
 */
export function registerCommonHandlers(rpcHandlerManager: RpcHandlerManager, workingDirectory: string, restrictPaths: boolean = true) {
 const files = new SafeFileIO(workingDirectory, restrictPaths);

    const maybeValidatePath = (targetPath: string): { valid: boolean; resolvedPath?: string; error?: string } => {
        if (!restrictPaths) {
            return { valid: true, resolvedPath: targetPath };
        }
        return validatePath(targetPath, workingDirectory);
    };

    rpcHandlerManager.registerHandler<BashRequest, BashResponse>('bash', async (data) => {
        logger.debug('Shell command request:', data.command);

        // Validate cwd if provided
        // Special case: "/" means "use shell's default cwd" (used by CLI detection)
        // Security: Still validate all other paths to prevent directory traversal
        if (data.cwd && data.cwd !== '/') {
            const validation = maybeValidatePath(data.cwd);
            if (!validation.valid) {
                return { success: false, error: validation.error };
            }
            data.cwd = validation.resolvedPath;
        }

        try {
            // Build options with shell enabled by default
            // Note: ExecOptions doesn't support boolean for shell, but exec() uses the default shell when shell is undefined
            // If cwd is "/", use undefined to let shell use its default (respects user's PATH)
            const options: ExecOptions = {
                cwd: data.cwd === '/' ? undefined : data.cwd,
                timeout: data.timeout || 30000, // Default 30 seconds timeout
                windowsHide: true, // Prevent cmd.exe popup on Windows for every RPC bash call
            };

            logger.debug('Shell command executing...', { cwd: options.cwd, timeout: options.timeout });
            const { stdout, stderr } = await execAsync(data.command, options);
            logger.debug('Shell command executed, processing result...');

            const result = {
                success: true,
                stdout: stdout ? stdout.toString() : '',
                stderr: stderr ? stderr.toString() : '',
                exitCode: 0
            };
            logger.debug('Shell command result:', {
                success: true,
                exitCode: 0,
                stdoutLen: result.stdout.length,
                stderrLen: result.stderr.length
            });
            return result;
        } catch (error) {
            const execError = error as NodeJS.ErrnoException & {
                stdout?: string;
                stderr?: string;
                code?: number | string;
                killed?: boolean;
            };

            // Check if the error was due to timeout
            if (execError.code === 'ETIMEDOUT' || execError.killed) {
                const result = {
                    success: false,
                    stdout: execError.stdout || '',
                    stderr: execError.stderr || '',
                    exitCode: typeof execError.code === 'number' ? execError.code : -1,
                    error: 'Command timed out'
                };
                logger.debug('Shell command timed out:', {
                    success: false,
                    exitCode: result.exitCode,
                    error: 'Command timed out'
                });
                return result;
            }

            // If exec fails, it includes stdout/stderr in the error
            const result = {
                success: false,
                stdout: execError.stdout ? execError.stdout.toString() : '',
                stderr: execError.stderr ? execError.stderr.toString() : execError.message || 'Command failed',
                exitCode: typeof execError.code === 'number' ? execError.code : 1,
                error: execError.message || 'Command failed'
            };
            logger.debug('Shell command failed:', {
                success: false,
                exitCode: result.exitCode,
                error: result.error,
                stdoutLen: result.stdout.length,
                stderrLen: result.stderr.length
            });
            return result;
        }
    });

    // Product-internal command handler. Arguments are passed directly to the
    // executable and are never parsed by a shell; keep `bash` only for the
    // explicit user-facing terminal capability.
    rpcHandlerManager.registerHandler<StructuredExecRequest, BashResponse>('exec', async (data) => {
        if (data.cwd && data.cwd !== '/') {
            const validation = maybeValidatePath(data.cwd);
            if (!validation.valid) return { success: false, error: validation.error };
            data.cwd = validation.resolvedPath;
        }

        try {
            const { stdout, stderr } = await execFileAsync(data.executable, data.args, {
                cwd: data.cwd === '/' ? undefined : data.cwd,
                timeout: data.timeout || 30_000,
                windowsHide: true,
                maxBuffer: 8 * 1024 * 1024,
                encoding: 'utf8',
            });
            return { success: true, stdout, stderr, exitCode: 0 };
        } catch (error) {
            const execError = error as NodeJS.ErrnoException & {
                stdout?: string;
                stderr?: string;
                code?: number | string;
                killed?: boolean;
            };
            return {
                success: false,
                stdout: execError.stdout || '',
                stderr: execError.stderr || '',
                exitCode: typeof execError.code === 'number' ? execError.code : -1,
                error: execError.code === 'ETIMEDOUT' || execError.killed
                    ? 'Command timed out'
                    : execError.message,
            };
        }
    });

       // Every filesystem request uses the shared byte/concurrency and path boundary.
    rpcHandlerManager.registerHandler<ReadFileRequest, ReadFileResponse>('readFile', async data => {
        try { return await files.read(data); }
        catch (error) { return {success:false,error:error instanceof Error ? error.message : 'Failed to read file'}; }
    });
    rpcHandlerManager.registerHandler<WriteFileRequest, WriteFileResponse>('writeFile', async data => {
        try { return await files.write(data); }
        catch (error) { return {success:false,error:error instanceof Error ? error.message : 'Failed to write file'}; }
    });
    rpcHandlerManager.registerHandler<DeleteFileRequest, DeleteFileResponse>('deleteFile', async data => {
        try { return await files.delete(data.path); }
        catch (error) { return {success:false,error:error instanceof Error ? error.message : 'Failed to delete file'}; }
    });
    rpcHandlerManager.registerHandler<ListDirectoryRequest, ListDirectoryResponse>('listDirectory', async data => {
        try { return await files.list(data.path); }
        catch (error) { return {success:false,error:error instanceof Error ? error.message : 'Failed to list directory'}; }
    });
    rpcHandlerManager.registerHandler<CreateDirectoryRequest, CreateDirectoryResponse>('createDirectory', async data => {
        try { return await files.createDirectory(data.path); }
        catch (error) { return {success:false,error:error instanceof Error ? error.message : 'Failed to create directory'}; }
    });

    rpcHandlerManager.registerHandler<GetDirectoryTreeRequest, GetDirectoryTreeResponse>('getDirectoryTree', async data => {
        try { return await files.tree(data.path, data.maxDepth); }
        catch (error) { return {success:false,error:error instanceof Error ? error.message : 'Failed to get directory tree'}; }
    });

    // Ripgrep handler - raw interface to ripgrep
    rpcHandlerManager.registerHandler<RipgrepRequest, RipgrepResponse>('ripgrep', async (data) => {
        logger.debug('Ripgrep request with args:', data.args, 'cwd:', data.cwd);

        const targetCwd = data.cwd || workingDirectory;
        const validation = maybeValidatePath(targetCwd);
        if (!validation.valid) {
            return { success: false, error: validation.error };
        }
        data.cwd = validation.resolvedPath;

        try {
            const result = await runRipgrep(data.args, { cwd: data.cwd });
            return {
                success: true,
                exitCode: result.exitCode,
                stdout: data.listing && data.args[0] === '--files'
                    ? projectFileListing(result.stdout, data.listing).join('\n')
                    : result.stdout.toString(),
                stderr: result.stderr.toString()
            };
        } catch (error) {
            logger.debug('Failed to run ripgrep:', error);
            return {
                success: false,
                error: error instanceof Error ? error.message : 'Failed to run ripgrep'
            };
        }
    });

    // Difftastic handler - raw interface to difftastic
    rpcHandlerManager.registerHandler<DifftasticRequest, DifftasticResponse>('difftastic', async (data) => {
        logger.debug('Difftastic request with args:', data.args, 'cwd:', data.cwd);

        const targetCwd = data.cwd || workingDirectory;
        const validation = maybeValidatePath(targetCwd);
        if (!validation.valid) {
            return { success: false, error: validation.error };
        }
        data.cwd = validation.resolvedPath;

        try {
            const result = await runDifftastic(data.args, { cwd: data.cwd });
            return {
                success: true,
                exitCode: result.exitCode,
                stdout: result.stdout.toString(),
                stderr: result.stderr.toString()
            };
        } catch (error) {
            logger.debug('Failed to run difftastic:', error);
            return {
                success: false,
                error: error instanceof Error ? error.message : 'Failed to run difftastic'
            };
        }
    });
}
