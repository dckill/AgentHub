import { expect, it } from 'vitest';
import { calculateUnifiedDiff } from './calculateDiff';

it('keeps the full line but avoids expensive matching of oversized lines', () => {
    const line = 'z'.repeat(513);
    const result = calculateUnifiedDiff(line, line + 'x');
    expect(result.stats).toEqual({ additions: 1, deletions: 1 });
    expect(result.hunks[0].lines.map(row => row.content)).toEqual([line, line + 'x']);
    expect(result.hunks[0].lines.every(row => !row.tokens)).toBe(true);
});

it('does not pair removed lines with additions beyond unchanged context', () => {
    const result = calculateUnifiedDiff('old text a\nkeep\n', 'keep\nold text b\n');
    expect(result.hunks[0].lines.every(row => !row.tokens)).toBe(true);
});
