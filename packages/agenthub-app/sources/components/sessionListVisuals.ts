import type { Theme } from '@/theme';
import type { StatusChipTone } from '@/components/glass/glassStyles';
import type { SessionState } from '@/utils/sessionUtils';

export type AgentLabelChipKind = 'codex' | 'claude';

export function getSessionSurfaces(theme: Theme) {
    return theme.dark
        ? {
              canvas: '#090B0D',
              card: '#14181C',
              heading: '#222B33',
              edge: '#363F46',
              chrome: '#101113',
              control: '#171B1E',
          }
        : {
              canvas: '#F7FAFC',
              card: '#FFFFFF',
              heading: '#EDF3F8',
              edge: '#D6E3ED',
              chrome: '#FFFFFF',
              control: '#F6F8FC',
          };
}

export function getProjectCardVisuals(theme: Theme) {
    const surfaces = getSessionSurfaces(theme);
    return {
        backgroundColor: surfaces.card,
        borderColor: surfaces.edge,
        marginBottom: 8,
        marginHorizontal: 5,
        borderWidth: 1,
        borderRadius: 12,
        overflow: 'hidden' as const,
    };
}

export function getSessionRowVisuals(theme: Theme, selected?: boolean) {
    const surfaces = getSessionSurfaces(theme);
    return {
        backgroundColor: selected ? theme.colors.accentSoft : surfaces.card,
        borderColor: selected ? theme.colors.borderStrong : theme.colors.divider,
    };
}

export function getSessionStateChip(state: SessionState, label: string): { label: string; tone: StatusChipTone } {
    switch (state) {
        case 'thinking':
            return { label, tone: 'running' };
        case 'permission_required':
            return { label, tone: 'pending' };
        case 'waiting':
            return { label, tone: 'active' };
        case 'disconnected':
        default:
            return { label, tone: 'offline' };
    }
}

export function getAgentLabelChipVisuals(theme: Theme, kind: AgentLabelChipKind) {
    if (kind === 'codex') {
        return theme.dark
            ? { backgroundColor: '#253B51', textColor: '#B1DBFF' }
            : { backgroundColor: '#E4EBFF', textColor: '#244695' };
    }
    return theme.dark
        ? { backgroundColor: '#473B33', textColor: '#FFE0BA' }
        : { backgroundColor: '#FFF0E7', textColor: '#8A431F' };
}
