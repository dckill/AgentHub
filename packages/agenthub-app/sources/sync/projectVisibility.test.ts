import { describe, expect, it } from 'vitest';
import { restoreProjectCustomizationForExplicitSession } from './projectVisibility';

describe('project visibility', () => {
    it('restores a hidden project only for an explicit new session', () => {
        const customizations = {
            'machine-1:/repo': { name: 'Repo', icon: 'code', archived: true },
            'machine-1:/other': { archived: true },
        };

        expect(restoreProjectCustomizationForExplicitSession(customizations, 'machine-1:/repo')).toEqual({
            'machine-1:/repo': { name: 'Repo', icon: 'code' },
            'machine-1:/other': { archived: true },
        });
        expect(restoreProjectCustomizationForExplicitSession(customizations, 'machine-1:/missing')).toBe(
            customizations,
        );
    });
});
