import { describe, expect, it } from 'vitest';

import ioniconsGlyphMap from '@expo/vector-icons/build/vendor/react-native-vector-icons/glyphmaps/Ionicons.json';
import {
    PROJECT_ICON_CHOICES,
    FOLDER_COLORS,
    getProjectIconIndex,
    getSessionProjectIcon,
    projectIconId,
    mergeProjectEdit,
    buildProjectKey,
    getDefaultProjectIcon,
    getProjectIconDefinition,
} from './projectIcons';

describe('projectIcons', () => {
    it('exposes the full professional vector project icon set', () => {
        expect(PROJECT_ICON_CHOICES).toHaveLength(428);
        expect(PROJECT_ICON_CHOICES.every((icon) => icon.id.startsWith('icon:'))).toBe(true);

        const iconIds = PROJECT_ICON_CHOICES.map((icon) => icon.id);
        expect(new Set(iconIds)).toHaveLength(iconIds.length);
        expect(PROJECT_ICON_CHOICES.every((icon) => icon.icon in ioniconsGlyphMap)).toBe(true);
    });

    it('falls back to a vector icon for unknown customizations', () => {
        expect(getProjectIconDefinition('icon:terminal').id).toBe('icon:terminal');
        expect(getProjectIconDefinition('not-a-project-icon').id).toBe(PROJECT_ICON_CHOICES[0].id);
    });

    it('assigns a vector icon by default', () => {
        const icon = getProjectIconDefinition(getDefaultProjectIcon('/workspace/app'));
        expect(icon.id.startsWith('icon:')).toBe(true);
    });

    it('normalizes project keys so equivalent paths stay grouped', () => {
        expect(buildProjectKey('machine-1', '/workspace/app/')).toBe('machine-1:/workspace/app');
        expect(buildProjectKey('machine-1', '/workspace//app')).toBe('machine-1:/workspace/app');
    });
});

describe('project folders', () => {
    it('round trips every symbol with every palette, including legacy defaults', () => {
        PROJECT_ICON_CHOICES.forEach((choice, index) => {
            expect(projectIconId(choice.id, choice.folder)).toBe(choice.id);
            for (const color of FOLDER_COLORS) {
                const saved = projectIconId(choice.id, color);
                expect(getProjectIconIndex(saved)).toBe(index);
                expect(getProjectIconDefinition(saved)).toEqual({ ...choice, folder: color });
            }
        });
    });

    it('keeps the selected symbol if a folder color is unavailable', () => {
        expect(getProjectIconDefinition('icon:git@unknown')).toEqual(getProjectIconDefinition('icon:git'));
        expect(getProjectIconDefinition('icon:git@constructor')).toEqual(getProjectIconDefinition('icon:git'));
    });

    it('keeps names, archive flags and folder settings independent across edits and projections', () => {
        const icon = projectIconId('icon:terminal', 'amber');
        const current = { name: 'Demo', icon, archived: true };
        const project = { displayName: 'Demo', icon };
        expect(mergeProjectEdit(current, project, 'Renamed', icon)).toEqual({ ...current, name: 'Renamed' });
        expect(mergeProjectEdit(current, project, 'Demo', 'icon:git')).toEqual({ ...current, icon: 'icon:git' });
        expect(mergeProjectEdit(undefined, project, 'Renamed', icon)).toEqual({ name: 'Renamed' });
        expect(getSessionProjectIcon({ metadata: { machineId: 'pc', path: '/src/' } }, { 'pc:/src': current })).toBe(
            icon,
        );
    });
});
