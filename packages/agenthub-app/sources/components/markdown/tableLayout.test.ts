import { describe, expect, it } from 'vitest';
import { getTableColumnWidths } from './tableLayout';
import type { MarkdownSpan } from './parseMarkdown';

const cell = (text: string): MarkdownSpan[] => [{ text, styles: [], url: null }];
const identity = (value: number) => value;

describe('Markdown table column widths', () => {
    it('accounts for full-width text and emoji instead of treating them as Latin characters', () => {
        const widths = getTableColumnWidths([cell('发布项目状态'), cell('abcdefgh')], [], identity);
        expect(widths[0]).toBe(120);
        expect(widths[1]).toBe(96);
        expect(getTableColumnWidths([cell('✅已发布并验证')], [], identity)[0]).toBe(136);
    });

    it('expands short tables to the available web width and preserves column proportions', () => {
        const widths = getTableColumnWidths([cell('发布项目状态'), cell('版本')], [], identity, 600);
        expect(widths).toEqual([312, 288]);
    });

    it('keeps wide tables scrollable and scales widths with text', () => {
        const headers = [cell('a'.repeat(80)), cell('b'.repeat(80))];
        expect(getTableColumnWidths(headers, [], identity, 500)).toEqual([360, 360]);
        expect(getTableColumnWidths([cell('中文表格')], [], (value) => value * 1.5)).toEqual([144]);
    });
});
