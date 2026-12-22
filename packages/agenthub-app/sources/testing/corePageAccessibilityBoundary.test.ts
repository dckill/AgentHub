import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const appSources = path.resolve(__dirname, '..');
const read = (relativePath: string) => fs.readFileSync(path.join(appSources, relativePath), 'utf8');

describe('authenticated core page accessibility boundary', () => {
    it('keeps the themed settings artwork decorative on Web and Native', () => {
        const settings = read('components/SettingsView.tsx');
        const banner = settings.match(/<Image[\s\S]*?agenthub-settings-banner[\s\S]*?\/>/)?.[0] ?? '';

        expect(banner).toContain('agenthub-settings-banner-light.png');
        expect(banner).toContain('agenthub-settings-banner-dark.png');
        expect(banner).toContain('alt=""');
        expect(banner).toContain('accessibilityLabel=""');
        expect(banner).toContain('accessible={false}');
        expect(banner).toContain('accessibilityElementsHidden');
        expect(banner).toContain('importantForAccessibility="no-hide-descendants"');
        expect(settings).toContain('role="main"');
        expect(settings).toContain('role="heading"');
        expect(settings).toContain('aria-level={1}');
    });

    it('keeps every New Session control at a physical 44-point minimum after UI scaling', () => {
        const screen = read('app/(app)/new/index.tsx');
        const styles = read('app/(app)/new/newSessionStyles.ts');
        const header = read('components/navigation/Header.tsx');
        const sidebar = read('components/SidebarView.tsx');

        expect(screen).toContain('const MINIMUM_TAP_TARGET = 44;');
        expect(screen).toContain('role="main"');
        expect(screen).toContain('Math.max(MINIMUM_TAP_TARGET + 2, s(COMPOSER_SEND_BUTTON_SIZE))');
        expect(screen).toContain('Math.max(11, s(COMPOSER_INPUT_VERTICAL_PADDING))');
        expect(screen).toContain('<Text role="heading" aria-level={1} style={styles.screenReaderHeading}>');
        expect(styles).toMatch(
            /collapseToggle:\s*\{[\s\S]{0,180}minWidth: MINIMUM_TAP_TARGET,[\s\S]{0,80}minHeight: MINIMUM_TAP_TARGET,/,
        );
        expect(styles).toMatch(/setupChip:\s*\{[\s\S]{0,100}minHeight: MINIMUM_TAP_TARGET,/);
        expect(styles).toMatch(/advancedHeader:\s*\{[\s\S]{0,100}minHeight: MINIMUM_TAP_TARGET,/);
        expect(styles).toMatch(/advancedPill:\s*\{[\s\S]{0,100}minHeight: MINIMUM_TAP_TARGET,/);
        expect(styles).toMatch(/collapsedRow:\s*\{[\s\S]{0,180}minHeight: MINIMUM_TAP_TARGET,/);
        expect(styles).toMatch(
            /collapsedIconButton:\s*\{[\s\S]{0,120}width: MINIMUM_TAP_TARGET,[\s\S]{0,80}height: MINIMUM_TAP_TARGET,/,
        );
        expect(screen).not.toContain('width: s(34), height: s(28)');
        expect(screen).not.toContain('setShowAdvancedSettings');
        expect(styles).toMatch(/setupChipRow:[\s\S]{0,110}flexWrap: 'nowrap'/);
        expect(screen).toMatch(/styles\.setupSubtitle[^>]*numberOfLines=\{2\}/);
        expect(screen).not.toMatch(/<ScrollView\s+horizontal[\s\S]{0,300}styles\.advancedPillRow/);
        expect(styles).toMatch(/advancedPillRow:\s*\{[\s\S]{0,160}flexWrap: 'nowrap',/);
        expect(screen).toMatch(/advancedPillText[\s\S]{0,380}numberOfLines=\{1\}/);
        expect(styles).toMatch(/searchInput:\s*\{[\s\S]{0,100}minHeight: MINIMUM_TAP_TARGET,/);
        expect(header).toMatch(/backButton:\s*\{[\s\S]{0,120}width: 44,[\s\S]{0,80}height: 44,/);
        expect(header).toContain('role="banner"');
        expect(sidebar).toContain('role="navigation"');
        expect(sidebar).toContain("accessibilityLabel={t('tabs.sessions')}");
    });

    it('exposes every phone Sessions state through one main region and localized heading', () => {
        const sessions = read('components/SessionsListWrapper.tsx');

        expect(sessions).toContain('role="main"');
        expect(sessions).toContain('role="heading"');
        expect(sessions).toContain('aria-level={1}');
        expect(sessions).toContain("{t('tabs.sessions')}");
    });

    it('lets audited Settings subtitles wrap instead of truncating long locales', () => {
        const settings = read('components/SettingsView.tsx');
        const item = read('components/Item.tsx');
        const subtitleItems = settings.match(/<Item[\s\S]*?subtitle=\{[\s\S]*?\/>/g) ?? [];

        expect(subtitleItems.length).toBeGreaterThanOrEqual(6);
        for (const item of subtitleItems) {
            expect(item).toContain('subtitleLines={0}');
            expect(item).toContain('titleLines={0}');
        }
        expect(item).toContain('titleLines?: number');
        expect(item).toContain('const effectiveTitleLines = titleLines !== undefined');
    });

    it('keeps picker options named and removes click-away surfaces from Tab order', () => {
        const screen = read('app/(app)/new/index.tsx');
        const controls = read('components/NewSessionSetupControls.tsx');

        expect(controls).toContain('accessibilityRole="radio"');
        expect(controls).toContain('accessibilityState={{ checked: isSelected }}');
        expect(controls).toContain('aria-checked={isSelected}');
        expect(screen).toContain('<ChoiceSheet');
        expect(read('components/ChoiceSheet.tsx')).toMatch(
            /Click-away backdrop[\s\S]{0,500}accessible=\{false\}[\s\S]{0,160}tabIndex=\{-1\}/,
        );
    });

    it('exposes the Devices page as the document main region with a level-one heading', () => {
        const devices = read('components/MachinesView.tsx');

        expect(devices).toContain('role="main"');
        expect(devices).toContain('role="heading" aria-level={1}');
        expect(devices).toContain("{t('tabs.machines')}");
    });
});
