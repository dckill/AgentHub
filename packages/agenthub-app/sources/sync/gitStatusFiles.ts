/**
 * Git status file-level functionality
 * Provides detailed git status with file-level changes and line statistics
 */

import { machineExec, sessionExec } from './ops';
import { storage } from './storage';
import { parseStatusSummaryV2, getCurrentBranchV2 } from './git-parsers/parseStatusV2';
import { parseNumStat, createDiffStatsMap } from './git-parsers/parseDiff';

export interface GitFileStatus {
    fileName: string;
    filePath: string;
    fullPath: string;
    status: 'modified' | 'added' | 'deleted' | 'renamed' | 'untracked';
    isStaged: boolean;
    linesAdded: number;
    linesRemoved: number;
    oldPath?: string; // For renamed files
    headOid?: string;
    indexOid?: string;
}

export interface GitStatusFiles {
    stagedFiles: GitFileStatus[];
    unstagedFiles: GitFileStatus[];
    branch: string | null;
    totalStaged: number;
    totalUnstaged: number;
    debugError?: string | null;
}

/**
 * Fetch detailed git status with file-level information
 */
export async function getGitStatusFiles(
    sessionId: string,
    onPaths?: (files: GitStatusFiles) => void,
): Promise<GitStatusFiles | null> {
    try {
        // Check if we have a session with valid metadata
        const session = storage.getState().sessions[sessionId];
        if (!session?.metadata?.path) {
            return null;
        }

        const metadata = session.metadata;
        if (!metadata) {
            return null;
        }

        const runSessionExec = async (args: string[]) =>
            sessionExec(sessionId, {
                executable: 'git',
                args,
                cwd: metadata.path,
                timeout: 10000,
            });

        const runGit = async (args: string[]) => {
            const sessionResult = await runSessionExec(args);
            if (sessionResult.success || sessionResult.exitCode === 0) {
                return sessionResult;
            }

            if (metadata.machineId) {
                const machineResult = await machineExec(metadata.machineId, {
                    executable: 'git',
                    args,
                    cwd: metadata.path,
                    timeout: 10000,
                });
                if (machineResult.success || machineResult.exitCode === 0) {
                    return machineResult;
                }
                return machineResult;
            }

            return sessionResult;
        };

        // Get git status in porcelain v2 format (includes branch info and repo check)
        // --untracked-files=all ensures we get individual files, not directories
        const statusResult = await runGit(['status', '--porcelain=v2', '--branch', '--untracked-files=all']);

        if (!statusResult.success || statusResult.exitCode !== 0) {
            // Not a git repo or git command failed
            return {
                stagedFiles: [],
                unstagedFiles: [],
                branch: null,
                totalStaged: 0,
                totalUnstaged: 0,
                debugError: statusResult.stderr || `exitCode=${statusResult.exitCode}`,
            };
        }

        const paths = parseGitStatusFilesV2(statusResult.stdout ?? '');
        const unstaged = paths.unstagedFiles.some((file) => file.status !== 'untracked');
        if (!unstaged && !paths.totalStaged) return paths;
        onPaths?.(paths);
        const withStats = async (files: GitFileStatus[], args: string[]) => {
            const diff = await runGit(args);
            if (!diff.success || !diff.stdout) return files;
            const stats = createDiffStatsMap(parseNumStat(diff.stdout));
            return files.map((file) => {
                const entry = stats[file.fullPath];
                return entry ? { ...file, linesAdded: entry.added, linesRemoved: entry.removed } : file;
            });
        };
        const [unstagedFiles, stagedFiles] = await Promise.all([
            unstaged ? withStats(paths.unstagedFiles, ['diff', '--numstat']) : paths.unstagedFiles,
            paths.totalStaged ? withStats(paths.stagedFiles, ['diff', '--cached', '--numstat']) : paths.stagedFiles,
        ]);
        return { ...paths, unstagedFiles, stagedFiles };
    } catch (error) {
        console.error('Error fetching git status files for session', sessionId, ':', error);
        return null;
    }
}

/**
 * Parse git status v2 and diff outputs into structured file data
 */
function parseGitStatusFilesV2(statusOutput: string): GitStatusFiles {
    const statusSummary = parseStatusSummaryV2(statusOutput);
    const branchName = getCurrentBranchV2(statusSummary);
    const stagedFiles: GitFileStatus[] = [];
    const unstagedFiles: GitFileStatus[] = [];

    for (const file of statusSummary.files) {
        const parts = file.path.split('/');
        const fileNameOnly = parts[parts.length - 1] || file.path;
        const filePathOnly = parts.slice(0, -1).join('/');

        // Create file status for staged changes
        if (file.index !== ' ' && file.index !== '.' && file.index !== '?') {
            const status = getFileStatusV2(file.index);

            stagedFiles.push({
                fileName: fileNameOnly,
                filePath: filePathOnly,
                fullPath: file.path,
                status,
                isStaged: true,
                linesAdded: 0,
                linesRemoved: 0,
                oldPath: file.from,
                headOid: file.hashHead,
                indexOid: file.hashIndex,
            });
        }

        // Create file status for unstaged changes
        if (file.working_dir !== ' ' && file.working_dir !== '.') {
            const status = getFileStatusV2(file.working_dir);

            unstagedFiles.push({
                fileName: fileNameOnly,
                filePath: filePathOnly,
                fullPath: file.path,
                status,
                isStaged: false,
                linesAdded: 0,
                linesRemoved: 0,
                oldPath: file.from,
                headOid: file.hashHead,
                indexOid: file.hashIndex,
            });
        }
    }

    // Add untracked files to unstaged
    for (const untrackedPath of statusSummary.not_added) {
        // Handle both files and directories (directories have trailing slash)
        const isDirectory = untrackedPath.endsWith('/');
        const cleanPath = isDirectory ? untrackedPath.slice(0, -1) : untrackedPath;
        const parts = cleanPath.split('/');
        const fileNameOnly = parts[parts.length - 1] || cleanPath;
        const filePathOnly = parts.slice(0, -1).join('/');

        // Skip directory entries since we're using --untracked-files=all
        // This is a fallback in case git still reports directories
        if (isDirectory) {
            console.warn(`Unexpected directory in untracked files: ${untrackedPath}`);
            continue;
        }

        unstagedFiles.push({
            fileName: fileNameOnly,
            filePath: filePathOnly,
            fullPath: cleanPath,
            status: 'untracked',
            isStaged: false,
            linesAdded: 0,
            linesRemoved: 0,
        });
    }

    return {
        stagedFiles,
        unstagedFiles,
        branch: branchName,
        totalStaged: stagedFiles.length,
        totalUnstaged: unstagedFiles.length,
        debugError: null,
    };
}

/**
 * Convert git status character to readable status (v2 format)
 */
function getFileStatusV2(statusChar: string): GitFileStatus['status'] {
    switch (statusChar) {
        case 'M':
            return 'modified';
        case 'A':
            return 'added';
        case 'D':
            return 'deleted';
        case 'R':
        case 'C':
            return 'renamed';
        case '?':
            return 'untracked';
        default:
            return 'modified';
    }
}
