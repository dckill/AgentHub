export type GitFileDiffSource = 'staged' | 'unstaged' | null | undefined;
export type StructuredCommand = { executable: string; args: string[] };

export function buildGitFileDiffExec(filePath: string, source: GitFileDiffSource, options?: { expanded: boolean; ignoreWhitespace: boolean }): StructuredCommand {
    const args = source === 'staged'
        ? ['diff', '--cached', '--no-ext-diff', '--', filePath]
        : source === 'unstaged'
            ? ['diff', '--no-ext-diff', '--', filePath]
            : ['diff', 'HEAD', '--no-ext-diff', '--', filePath];
    const flags = [];
    if (options?.expanded) flags.push('--unified=12');
    if (options?.ignoreWhitespace) flags.push('--ignore-all-space');
    args.splice(args.length - 2, 0, ...flags);
    return { executable: 'git', args };
}

export function buildGitFileReadExec(filePath: string): StructuredCommand {
    return { executable: 'cat', args: ['--', filePath] };
}

export function buildGitWorktreeRemoveExec(worktreePath: string): StructuredCommand {
    return { executable: 'git', args: ['worktree', 'remove', '--', worktreePath] };
}
