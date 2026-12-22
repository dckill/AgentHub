import { Metadata } from '@/sync/storageTypes';

/**
 * Get a relative path from an absolute path using the metadata base path
 */
export function getRelativePath(metadata: Metadata | null | undefined, filePath: string): string {
    if (!metadata?.path) return filePath;
    const path = filePath.replace(/\\/g, '/');
    const root = metadata.path.replace(/\\/g, '/').replace(/\/+$/, '');
    if (path === root) return '';
    return path.startsWith(root + '/') ? path.slice(root.length + 1) : filePath;
}
