export type ProjectCustomization = { name?: string; icon?: string; archived?: boolean };

export function restoreProjectCustomizationForExplicitSession(
    projectCustomizations: Record<string, ProjectCustomization>,
    projectKey: string,
): Record<string, ProjectCustomization> {
    const current = projectCustomizations[projectKey];
    if (!current?.archived) return projectCustomizations;
    const { archived: _archived, ...restored } = current;
    return { ...projectCustomizations, [projectKey]: restored };
}
