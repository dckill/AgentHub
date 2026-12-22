import * as React from 'react';
import type { TreeNode } from '@/sync/ops';
import {
    createDirectoryTreeSource,
    getDirectoryBrowserRootPath,
    type DirectoryTreeSourceDescriptor,
} from '@/utils/directoryTreeSource';
import { runSessionActionRequest } from '@/sync/sessionActionRequestLifecycle';
import { sync } from '@/sync/sync';

// Extended tree node with lazy-loaded children state
export type LocalTreeNode = {
    name: string;
    path: string;
    type: 'file' | 'directory';
    size?: number;
    modified?: number;
    childrenLoaded: boolean;
    children: LocalTreeNode[];
};

function toLocalTreeNode(node: TreeNode): LocalTreeNode {
    return {
        name: node.name,
        path: node.path,
        type: node.type,
        size: node.size,
        modified: node.modified,
        childrenLoaded: node.type === 'directory' ? (node.children?.length ?? 0) > 0 : true,
        children: (node.children ?? []).map(toLocalTreeNode),
    };
}

function sortLocalTree(nodes: LocalTreeNode[]): LocalTreeNode[] {
    const sorted = [...nodes].sort((a, b) => {
        if (a.type !== b.type) return a.type === 'directory' ? -1 : 1;
        return a.name.localeCompare(b.name);
    });
    for (const node of sorted) {
        if (node.type === 'directory') {
            node.children = sortLocalTree(node.children);
        }
    }
    return sorted;
}

// Insert loaded children into the tree at the given path (matches by node.path)
function insertChildren(tree: LocalTreeNode[], targetPath: string, children: LocalTreeNode[]): LocalTreeNode[] {
    return tree.map((node) => {
        if (node.type === 'directory' && node.path === targetPath) {
            return { ...node, children: sortLocalTree(children), childrenLoaded: true };
        }
        if (node.type === 'directory' && node.children.length > 0) {
            const updatedChildren = insertChildren(node.children, targetPath, children);
            if (updatedChildren !== node.children) {
                return { ...node, children: updatedChildren };
            }
        }
        return node;
    });
}

// Find a node by its exact path in the tree
function findNodeByPath(nodes: LocalTreeNode[], targetPath: string): LocalTreeNode | undefined {
    for (const node of nodes) {
        if (node.path === targetPath) return node;
        if (node.type === 'directory' && node.children.length > 0) {
            const found = findNodeByPath(node.children, targetPath);
            if (found) return found;
        }
    }
    return undefined;
}

function getUnavailableDirectoryRpcMessage(descriptorKind: DirectoryTreeSourceDescriptor['kind']): string {
    return descriptorKind === 'session'
        ? 'Session connection is not ready yet. Try again after it reconnects.'
        : 'Machine daemon is not ready yet. Try again after it reconnects.';
}

export function useDirectoryTree(sourceDescriptor: DirectoryTreeSourceDescriptor | string, rootPath?: string | null) {
    const [tree, setTree] = React.useState<LocalTreeNode[]>([]);
    const [isLoading, setIsLoading] = React.useState(false);
    const [expanded, setExpanded] = React.useState<Set<string>>(() => new Set());
    const [loadingPaths, setLoadingPaths] = React.useState<Set<string>>(() => new Set());
    const [error, setError] = React.useState<string | null>(null);
    const descriptorKind = typeof sourceDescriptor === 'string' ? 'session' : sourceDescriptor.kind;
    const descriptorId = typeof sourceDescriptor === 'string'
        ? sourceDescriptor
        : sourceDescriptor.kind === 'session'
            ? sourceDescriptor.sessionId
            : sourceDescriptor.machineId;
    const descriptor: DirectoryTreeSourceDescriptor = React.useMemo(() => (
        descriptorKind === 'session'
            ? { kind: 'session', sessionId: descriptorId }
            : { kind: 'machine', machineId: descriptorId }
    ), [descriptorId, descriptorKind]);
    const source = React.useMemo(() => createDirectoryTreeSource(descriptor), [descriptor]);
    const effectiveRootPath = React.useMemo(
        () => getDirectoryBrowserRootPath(descriptor, rootPath),
        [descriptor, rootPath],
    );

    const [reload, refresh] = React.useReducer((value: number) => value + 1, 0);
    const epoch = React.useRef(0);
    const pending = React.useRef(new Set<string>());

    // Load initial tree
    React.useEffect(() => {
        epoch.current++;
        pending.current.clear();
        setLoadingPaths(new Set());
        setExpanded(new Set());
        setTree([]);
        setError(null);
        if (!effectiveRootPath) {
            setTree([]);
            setIsLoading(false);
            return;
        }
        let cancelled = false;
        const generation = sync.getAccountGeneration();
        const isCurrent = () => !cancelled && generation !== null && sync.getAccountGeneration() === generation;

        const load = async () => {
            if (!isCurrent()) return;
            setIsLoading(true);
            setError(null);
            try {
                const available = await runSessionActionRequest({
                    isCurrent,
                    request: () => source.isMethodAvailable('getDirectoryTree'),
                });
                if (available === null) return;
                if (!available) {
                    if (isCurrent()) {
                        setTree([]);
                        setError(getUnavailableDirectoryRpcMessage(descriptor.kind));
                    }
                    return;
                }
                const result = await runSessionActionRequest({
                    isCurrent,
                    request: () => source.getDirectoryTree(effectiveRootPath, 1),
                });
                if (result === null) return;
                if (isCurrent()) {
                    if (result.success && result.tree) {
                        const localChildren = sortLocalTree(
                            (result.tree.children ?? []).map(toLocalTreeNode),
                        );
                        setTree(localChildren);
                    } else {
                        setError(result.error ?? 'Failed to load directory');
                    }
                }
            } catch (e) {
                if (isCurrent()) {
                    setError(e instanceof Error ? e.message : 'Unknown error');
                }
            } finally {
                if (isCurrent()) {
                    setIsLoading(false);
                }
            }
        };

        load();
        return () => { cancelled = true; epoch.current++; };
    }, [descriptorId, descriptor.kind, effectiveRootPath, source, reload]);

    const toggleNode = React.useCallback(async (path: string) => {
        const generation = sync.getAccountGeneration();
        const started = epoch.current;
        const isCurrent = () => started === epoch.current && generation !== null && sync.getAccountGeneration() === generation;
        if (!isCurrent()) return;
        const node = findNodeByPath(tree, path);
        if (!node || node.type !== 'directory') return;
        setExpanded(previous => {
            const next = new Set(previous);
            if (next.has(path)) next.delete(path);
            else next.add(path);
            return next;
        });
        if (expanded.has(path) || node.childrenLoaded || pending.current.has(path)) return;
        pending.current.add(path);
        setLoadingPaths(new Set(pending.current));
        try {
            const available = await source.isMethodAvailable('listDirectory');
            if (!isCurrent()) return;
            if (!available) throw new Error(getUnavailableDirectoryRpcMessage(descriptor.kind));
            const result = await source.listDirectory(path);
            if (!isCurrent()) return;
            if (!result.success || !result.entries) throw new Error(result.error || 'Directory unavailable');
            const children: LocalTreeNode[] = result.entries.map(entry => ({
                name: entry.name,
                path: path.replace(/[/\\]$/, '') + '/' + entry.name,
                type: entry.type === 'directory' ? 'directory' : 'file',
                size: entry.size,
                modified: entry.modified,
                childrenLoaded: entry.type !== 'directory',
                children: [],
            }));
            setTree(previous => insertChildren(previous, path, children));
        } catch (reason) {
            if (!isCurrent()) return;
            setError(reason instanceof Error ? reason.message : 'Directory unavailable');
            setExpanded(previous => {
                const next = new Set(previous);
                next.delete(path);
                return next;
            });
        } finally {
            if (isCurrent()) {
                pending.current.delete(path);
                setLoadingPaths(new Set(pending.current));
            }
        }
    }, [descriptor.kind, source, tree, expanded]);

    const collapseAll = React.useCallback(() => {
        setExpanded(new Set());
    }, []);

    const expandAll = React.useCallback(() => {
        const allDirPaths: string[] = [];
        const collect = (nodes: LocalTreeNode[]) => {
            for (const node of nodes) {
                if (node.type === 'directory') {
                    allDirPaths.push(node.path);
                    collect(node.children);
                }
            }
        };
        collect(tree);
        setExpanded(new Set(allDirPaths));
    }, [tree]);

    return {
        tree,
        isLoading,
        error,
        expanded,
        loadingPaths,
        toggleNode,
        refresh,
        collapseAll,
        expandAll,
    } as const;
}
