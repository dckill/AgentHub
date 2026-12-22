import type { MarkdownSpan } from './parseMarkdown';

const MIN_WIDTH = 96;
const MAX_WIDTH = 360;

function textWidth(spans: MarkdownSpan[]): number {
    let width = 0;
    for (const span of spans) {
        for (const char of span.text) {
            const code = char.codePointAt(0)!;
            if ((code >= 0x300 && code <= 0x36f) || code === 0xfe0f || code === 0x200d) continue;
            const wide =
                (code >= 0x2e80 && code <= 0x9fff) ||
                (code >= 0xac00 && code <= 0xd7af) ||
                (code >= 0xf900 && code <= 0xfaff) ||
                (code >= 0xff01 && code <= 0xff60) ||
                (code >= 0xffe0 && code <= 0xffe6) ||
                (code >= 0x20000 && code <= 0x3ffff) ||
                (code >= 0x1f000 && code <= 0x1faff) ||
                (code >= 0x2600 && code <= 0x27bf);
            width += wide ? 16 : 8.5;
        }
    }
    return width;
}

export function getTableColumnWidths(
    headers: MarkdownSpan[][],
    rows: MarkdownSpan[][][],
    scale: (value: number) => number,
    availableWidth = 0,
): number[] {
    const widths = headers.map((header, index) => {
        const content = rows.reduce((max, row) => Math.max(max, textWidth(row[index] ?? [])), textWidth(header));
        return Math.min(scale(MAX_WIDTH), Math.max(scale(MIN_WIDTH), scale(content + 24)));
    });
    const total = widths.reduce((sum, width) => sum + width, 0);
    if (widths.length && availableWidth > total) {
        const extra = (availableWidth - total) / widths.length;
        return widths.map((width) => width + extra);
    }
    return widths;
}
