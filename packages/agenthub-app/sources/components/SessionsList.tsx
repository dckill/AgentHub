import React from 'react';
import { Platform, View, FlatList, TextInput, Text, Pressable } from 'react-native';
import { ProjectListViewItem, useProjectListViewData } from '@/sync/storage';
import { ProjectGroupView, MachineSeparator } from './ActiveSessionsGroupCompact';
import Ionicons from '@expo/vector-icons/Ionicons';
import { getSessionSurfaces } from './sessionListVisuals';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { UpdateBanner } from './UpdateBanner';
import { isTauri } from '@/utils/isTauri';
import { useIsTablet } from '@/utils/responsive';
import { layout } from './layout';
import { requestReview } from '@/utils/requestReview';
import { gitStatusSync } from '@/sync/gitStatusSync';
import { t } from '@/text';
import { SessionChrome } from './SessionChrome';
import { filterProjects } from '@/sync/sessionNavigation';
import { useAllMachines, storage, useSetting } from '@/sync/storage';
import { filterCollapsedMachineProjects } from '@/utils/sessionListMachineCollapse';
import { buildActiveCodexMirrorSyncKey } from '@/sync/officialArchiveSync';
import {
    buildOfficialDiscoveryScopesForProjectList,
    collectProjectSessionIds,
    refreshOfficialThreadsForProjectList,
} from '@/sync/sessionListRefresh';
import { sync } from '@/sync/sync';

const stylesheet = StyleSheet.create((theme) => ({
    container: {
        flex: 1,
        flexDirection: 'row',
        justifyContent: 'center',
        alignItems: 'stretch',
        backgroundColor: getSessionSurfaces(theme).canvas,
    },
    toolbar: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 8,
        paddingHorizontal: 14,
        paddingTop: 6,
        paddingBottom: 6,
        borderBottomWidth: StyleSheet.hairlineWidth,
        borderBottomColor: getSessionSurfaces(theme).edge,
    },
    control: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 7,
        minHeight: 44,
        paddingHorizontal: 11,
        backgroundColor: getSessionSurfaces(theme).control,
        borderRadius: 12,
        borderWidth: 1,
        borderColor: getSessionSurfaces(theme).edge,
    },
    search: { flex: 1, minWidth: 0 },
    input: { flex: 1, minWidth: 0, minHeight: 42, paddingVertical: 0, color: theme.colors.text, fontSize: 14 },
    filter: { maxWidth: '43%' },
    filterText: { flexShrink: 1, fontWeight: '600', color: theme.colors.text },
    filterActive: { backgroundColor: theme.colors.accentSoft, borderColor: theme.colors.accent },
    contentContainer: {
        flex: 1,
        minWidth: 0,
    },
}));

export function SessionsList({ active = true }: { active?: boolean } = {}) {
    const styles = stylesheet;
    const tablet = useIsTablet();
    const maxWidth = Platform.OS === 'web' && tablet && !isTauri() ? undefined : layout.maxWidth;
    const data = useProjectListViewData();
    const { theme } = useUnistyles();
    const pins = useSetting('pinnedSessionIds');
    const [query, setQuery] = React.useState('');
    const [waiting, setWaiting] = React.useState(false);
    const deferredQuery = React.useDeferredValue(query);
    const fullProjects = React.useMemo(
        () =>
            new Map(
                (data ?? []).flatMap((item) =>
                    item.type === 'project-group' ? [[item.project.key, item.project] as const] : [],
                ),
            ),
        [data],
    );
    const dataRef = React.useRef(data);
    const machines = useAllMachines({ includeOffline: true });
    const activeCodexMirrorSyncKey = storage((state) => buildActiveCodexMirrorSyncKey(state.sessions));
    // A search starts with all matches visible. Folding its results must not
    // change which machines are open when the user returns to the full list.
    const [collapsed, setCollapsed] = React.useState<Set<string>>(() => new Set());
    const [filteredCollapsed, setFilteredCollapsed] = React.useState<Set<string>>(() => new Set());
    const filtering = !!deferredQuery.trim() || waiting;
    const collapsedMachineIds = filtering ? filteredCollapsed : collapsed;
    const setCollapsedMachineIds = filtering ? setFilteredCollapsed : setCollapsed;
    React.useEffect(() => {
        dataRef.current = data;
    }, [data]);

    const machinesRef = React.useRef(machines);
    machinesRef.current = machines;
    const availability = JSON.stringify(
        machines
            .map((m) => [m.id, m.active, !!m.metadata?.cliAvailability?.codex, !!m.metadata?.cliAvailability?.claude])
            .sort(),
    );
    const officialDiscoveryScopes = React.useMemo(() => {
        return buildOfficialDiscoveryScopesForProjectList(data, machines);
    }, [data, machines]);
    const officialDiscoveryScopeKey = React.useMemo(
        () => officialDiscoveryScopes.map((scope) => `${scope.machineId}:${scope.paths.join(',')}`).join('|'),
        [officialDiscoveryScopes],
    );
    const projectSyncSessionIds = React.useMemo(() => collectProjectSessionIds(data), [data]);
    const projectSyncSessionKey = projectSyncSessionIds.join('|');
    const visibleData = React.useMemo(() => {
        if (!data) {
            return null;
        }
        const filtered = filterProjects(data, deferredQuery, waiting, pins);
        return filterCollapsedMachineProjects(filtered, collapsedMachineIds);
    }, [collapsedMachineIds, data, deferredQuery, waiting, pins]);
    const toggleMachineCollapsed = React.useCallback(
        (machineId: string) => {
            setCollapsedMachineIds((current) => {
                const next = new Set(current);
                if (next.has(machineId)) {
                    next.delete(machineId);
                } else {
                    next.add(machineId);
                }
                return next;
            });
        },
        [setCollapsedMachineIds],
    );

    // Request review
    React.useEffect(() => {
        if (data && data.length > 0) {
            requestReview();
        }
    }, [data && data.length > 0]);

    React.useEffect(() => {
        if (!active || !projectSyncSessionKey) {
            return;
        }

        projectSyncSessionKey.split('|').forEach((sessionId) => {
            gitStatusSync.getSync(sessionId).invalidate();
        });
    }, [active, projectSyncSessionKey]);

    React.useEffect(() => {
        if (!active) return;
        let cancelled = false;
        const generation = sync.getAccountGeneration();
        if (generation === null) {
            return () => {
                cancelled = true;
            };
        }
        void refreshOfficialThreadsForProjectList({
            projectItems: dataRef.current,
            generation,
            machines: machinesRef.current,
            sessions: storage.getState().sessions,
            isCurrent: () => !cancelled && sync.getAccountGeneration() === generation,
            applyOfficialThreads: (machineId, threads) => {
                if (!cancelled && sync.getAccountGeneration() === generation) {
                    storage.getState().applyOfficialCodexThreads(machineId, threads);
                }
            },
        });

        return () => {
            cancelled = true;
        };
    }, [active, activeCodexMirrorSyncKey, availability, officialDiscoveryScopeKey]);

    const HeaderComponent = React.useCallback(() => {
        return <UpdateBanner />;
    }, []);

    const renderItem = React.useCallback(
        ({ item }: { item: ProjectListViewItem }) => {
            if (item.type === 'machine-separator') {
                return (
                    <MachineSeparator
                        machineName={item.machineName}
                        machineId={item.machineId}
                        collapsed={collapsedMachineIds.has(item.machineId)}
                        onToggleCollapsed={toggleMachineCollapsed}
                    />
                );
            }
            return (
                <ProjectGroupView
                    project={item.project}
                    fullProject={fullProjects.get(item.project.key)}
                    searching={!!deferredQuery.trim()}
                />
            );
        },
        [collapsedMachineIds, toggleMachineCollapsed, fullProjects, deferredQuery],
    );

    const keyExtractor = React.useCallback((item: ProjectListViewItem) => {
        if (item.type === 'machine-separator') return `sep-${item.machineId}`;
        return `project-${item.project.key}`;
    }, []);

    // Early return if no data yet
    if (!data) {
        return <View style={styles.container} />;
    }

    return (
        <View style={styles.container}>
            <View style={[styles.contentContainer, { maxWidth }]}>
                <View style={styles.toolbar}>
                    <SessionChrome edge="search" />
                    <View style={[styles.control, styles.search]}>
                        <Ionicons name="search-outline" size={18} color={theme.colors.textSecondary} />
                        <TextInput
                            editable={active}
                            value={query}
                            onChangeText={(text) => {
                                setQuery(text);
                                setFilteredCollapsed((current) => (current.size ? new Set<string>() : current));
                            }}
                            placeholder={t('status.searchSessions')}
                            accessibilityLabel={t('status.searchSessions')}
                            placeholderTextColor={theme.colors.textSecondary}
                            clearButtonMode="while-editing"
                            autoCapitalize="none"
                            autoCorrect={false}
                            style={styles.input}
                        />
                    </View>
                    <Pressable
                        accessibilityRole="button"
                        accessibilityState={{ selected: waiting }}
                        onPress={() => {
                            setWaiting((value) => !value);
                            setFilteredCollapsed(new Set());
                        }}
                        style={[styles.control, styles.filter, waiting && styles.filterActive]}
                    >
                        <Ionicons
                            name={waiting ? 'checkmark-circle' : 'desktop-outline'}
                            size={17}
                            color={theme.colors.text}
                        />
                        <Text numberOfLines={2} style={styles.filterText}>
                            {t('status.needsAnswer')}
                        </Text>
                    </Pressable>
                </View>
                <FlatList
                    persistentScrollbar={false}
                    indicatorStyle={theme.dark ? 'white' : 'black'}
                    scrollIndicatorInsets={{ right: 2 }}
                    keyboardShouldPersistTaps="handled"
                    ListEmptyComponent={
                        query || waiting ? (
                            <Text style={{ color: theme.colors.textSecondary, padding: 20 }}>
                                {t('status.noMatches')}
                            </Text>
                        ) : null
                    }
                    data={visibleData}
                    renderItem={renderItem}
                    keyExtractor={keyExtractor}
                    contentContainerStyle={{ paddingBottom: 12, paddingHorizontal: 5 }}
                    ListHeaderComponent={HeaderComponent}
                    windowSize={5}
                    maxToRenderPerBatch={8}
                    initialNumToRender={12}
                />
            </View>
        </View>
    );
}
