import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const currentDir = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(join(currentDir, 'SessionsList.tsx'), 'utf8');
const activeSessionsGroupSource = readFileSync(join(currentDir, 'ActiveSessionsGroupCompact.tsx'), 'utf8');

describe('SessionsList gesture behavior', () => {
    it('does not attach pull-to-refresh to the outer session list', () => {
        expect(source).not.toContain('RefreshControl');
        expect(source).not.toContain('refreshControl=');
    });

    it('keeps desktop sessions in a bounded, independently scrollable sheet', () => {
        const sheet = readFileSync(join(currentDir, 'DesktopSessionsSheet.tsx'), 'utf8');
        expect(activeSessionsGroupSource).toContain('desktopCount={desktop.length}');
        expect(activeSessionsGroupSource).not.toContain('officialCandidatesScroll');
        expect(sheet).toContain('<Modal');
        expect(sheet).toContain('<FlatList');
        expect(sheet).toContain("maxHeight: '82%'");
    });
});
