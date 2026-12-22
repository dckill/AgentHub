import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const sources = join(__dirname, '..');

describe('MachinesView operational and action boundaries', () => {
    it('derives page states from data readiness and socket status', () => {
        const source = readFileSync(join(sources, 'components/MachinesView.tsx'), 'utf8');
        expect(source).toContain('useIsDataReady');
        expect(source).toContain('useSocketStatus');
        expect(source).toContain('buildMachinesViewModel');
        expect(source).toContain('accessibilityLiveRegion="polite"');
        expect(source).toContain("t('homeOverview.connectionSettings')");
        expect(source).toContain("pageModel.state !== 'offline' && isMachineOnline(machine)");
        expect(source).toContain('viewportWidth < 480');
        expect(source).toContain("flexDirection: 'column'");
    });

    it('keeps top, device and group actions named and at least 44 points', () => {
        const view = readFileSync(join(sources, 'components/MachinesView.tsx'), 'utf8');
        const route = readFileSync(join(sources, 'app/(app)/machines/index.tsx'), 'utf8');
        const transfer = readFileSync(join(sources, 'components/FileTransferBadge.tsx'), 'utf8');

        expect(view).toContain("getAccessibleActionProps(t('machines.deviceActions')");
        expect(view).toContain("getAccessibleActionProps(t('machines.groupActions')");
        expect(view).toContain('minWidth: 44');
        expect(view).toContain('minHeight: 44');
        expect(route).toContain("accessibilityLabel={t('common.fileTransfers')}");
        expect(transfer).toContain('width: 44');
        expect(transfer).toContain('height: 44');
    });

    it('shares the active navigation finish with the actual phone and tablet dashboard actions', () => {
        const view = readFileSync(join(sources, 'components/MachinesView.tsx'), 'utf8');
        const tablet = readFileSync(join(sources, 'components/HomeOverview.tsx'), 'utf8');
        const tabs = readFileSync(join(sources, 'components/TabBar.tsx'), 'utf8');
        expect(view).toMatch(/dashboardAction:\s*\{[\s\S]{0,160}minHeight: 44,/);
        for (const page of [view, tablet]) {
            const start = page.indexOf("router.navigate('/new')");
            expect(start).toBeGreaterThan(0);
            const button = page.slice(start, page.indexOf('</Pressable>', start));
            expect(button).toContain('<AmberRaisedFill');
            expect(button).toContain('name="chatbubble-ellipses-outline"');
            expect(button).toContain('amber.textColor');
            expect(button).toContain('amberFrameStyle');
            expect(button).toContain('canStartSession');
        }
        expect(tabs).toContain('props.active ? <AmberRaisedFill');
    });

    it('guards asynchronous group prompts before projecting account settings', () => {
        const view = readFileSync(join(sources, 'components/MachinesView.tsx'), 'utf8');

        expect(view).toContain("import { sync } from '@/sync/sync';");
        expect(view).toContain("import { runSessionActionRequest } from '@/sync/sessionActionRequestLifecycle';");
        expect(view).toContain('const generation = sync.getAccountGeneration();');
        expect(view).toContain('runSessionActionRequest({');
    });
});
