import { projectFileListing, type FileListing } from '@artsum/agenthub-wire';
/**
 * Suggestion file search functionality using ripgrep for fast file discovery
 * Provides fuzzy search capabilities with in-memory caching for autocomplete suggestions
 */

import type Fuse from 'fuse.js';
import { sessionRipgrep } from './ops';
import { AsyncLock } from '@/utils/lock';

export interface FileItem {
    fileName: string;
    filePath: string;
    fullPath: string;
    fileType: 'file' | 'folder';
}

interface SearchOptions {
    limit?: number;
    threshold?: number;
}

interface SessionCache {
    files: FileItem[];
    fuse: Fuse<FileItem> | null;
    lastRefresh: number;
    refreshLock: AsyncLock;
}

class FileSearchCache {
    private sessions = new Map<string, SessionCache>();
    private cacheTimeout = 5 * 60 * 1000; // 5 minutes

    private getOrCreateSessionCache(sessionId: string): SessionCache {
        let cache = this.sessions.get(sessionId);
        if (!cache) {
            cache = {
                files: [],
                fuse: null,
                lastRefresh: 0,
                refreshLock: new AsyncLock(),
            };
            this.sessions.set(sessionId, cache);
        }
        return cache;
    }

    private async initializeFuse(cache: SessionCache): Promise<void> {
        if (cache.files.length === 0) {
            cache.fuse = null;
            return;
        }

        const { default: Fuse } = await import('fuse.js');

        const fuseOptions = {
            keys: [
                { name: 'fileName', weight: 0.7 }, // Higher weight for file/directory name
                { name: 'fullPath', weight: 0.3 }, // Lower weight for full path
            ],
            threshold: 0.3,
            includeScore: true,
            shouldSort: true,
            minMatchCharLength: 1,
            ignoreLocation: true,
            useExtendedSearch: true,
            // Allow fuzzy matching on slashes for directories
            distance: 100,
        };

        cache.fuse = new Fuse(cache.files, fuseOptions);
    }

    private async ensureCacheValid(sessionId: string): Promise<void> {
        const cache = this.getOrCreateSessionCache(sessionId);
        const now = Date.now();

        // Check if cache needs refresh
        if (now - cache.lastRefresh <= this.cacheTimeout && cache.files.length > 0) {
            return; // Cache is still valid
        }

        // Use lock to prevent concurrent refreshes for this session
        await cache.refreshLock.inLock(async () => {
            // Double-check after acquiring lock
            const currentTime = Date.now();
            if (currentTime - cache.lastRefresh < 1000) {
                // Skip if refreshed within last second
                return;
            }

            const response = await sessionRipgrep(sessionId, ['--files', '--follow'], undefined);

            if (!response.success || !response.stdout) {
                return;
            }

            // Parse the output into file items
            const filePaths = response.stdout.split('\n').filter((path) => path.trim().length > 0);

            // Clear existing files
            cache.files = [];

            // Add all files
            filePaths.forEach((path) => {
                const parts = path.split('/');
                const fileName = parts[parts.length - 1] || path;
                const filePath = parts.slice(0, -1).join('/') || '';

                cache.files.push({
                    fileName,
                    filePath: filePath ? filePath + '/' : '',
                    fullPath: path,
                    fileType: 'file' as const,
                });
            });

            // Add unique directories with trailing slash
            const directories = new Set<string>();
            filePaths.forEach((path) => {
                const parts = path.split('/');
                for (let i = 1; i <= parts.length - 1; i++) {
                    const dirPath = parts.slice(0, i).join('/');
                    if (dirPath) {
                        directories.add(dirPath);
                    }
                }
            });

            directories.forEach((dirPath) => {
                const parts = dirPath.split('/');
                const dirName = parts[parts.length - 1] + '/'; // Add trailing slash to directory name
                const parentPath = parts.slice(0, -1).join('/');

                cache.files.push({
                    fileName: dirName,
                    filePath: parentPath ? parentPath + '/' : '',
                    fullPath: dirPath + '/', // Add trailing slash to full path
                    fileType: 'folder',
                });
            });

            await this.initializeFuse(cache);
            cache.lastRefresh = Date.now();
        });
    }

    async search(sessionId: string, query: string, options: SearchOptions = {}): Promise<FileItem[]> {
        await this.ensureCacheValid(sessionId);
        const cache = this.getOrCreateSessionCache(sessionId);

        if (!cache.fuse || cache.files.length === 0) {
            return [];
        }

        const { limit = 10, threshold = 0.3 } = options;

        // If query is empty, return most recently modified files
        if (!query || query.trim().length === 0) {
            return cache.files.slice(0, limit);
        }

        // Perform fuzzy search
        const searchOptions = {
            limit,
            threshold,
        };

        const results = cache.fuse.search(query, searchOptions);
        return results.map((result) => result.item);
    }

    getAllFiles(sessionId: string): FileItem[] {
        const cache = this.sessions.get(sessionId);
        return cache ? [...cache.files] : [];
    }

    async loadAllFiles(sessionId: string): Promise<FileItem[]> {
        await this.ensureCacheValid(sessionId);
        return this.getAllFiles(sessionId);
    }

    clearCache(sessionId?: string): void {
        if (sessionId) {
            this.sessions.delete(sessionId);
        } else {
            this.sessions.clear();
        }
    }
}

// Export singleton instance
export const fileSearchCache = new FileSearchCache();

// Main export: search files with fuzzy matching
export async function searchFiles(sessionId: string, query: string, options: SearchOptions = {}): Promise<FileItem[]> {
    return fileSearchCache.search(sessionId, query, options);
}

export async function loadAllFiles(sessionId: string): Promise<FileItem[]> {
    return fileSearchCache.loadAllFiles(sessionId);
}

// Browsing does not need the full fuzzy-search index. Older runners may
// ignore the optional projection, so bound their responses locally too.
export async function listVisibleFiles(sessionId: string, listing: FileListing): Promise<FileItem[]> {
    const result = await sessionRipgrep(sessionId, ['--files', '--follow'], undefined, listing);
    if (!result.success) throw new Error(result.error ?? 'File listing failed');
    return projectFileListing(result.stdout ?? '', listing).map((fullPath) => {
        const folder = fullPath.endsWith('/');
        const split = fullPath.lastIndexOf('/', fullPath.length - (folder ? 2 : 1)) + 1;
        return {
            fullPath,
            fileName: fullPath.slice(split),
            filePath: fullPath.slice(0, split),
            fileType: folder ? 'folder' : 'file',
        };
    });
}
