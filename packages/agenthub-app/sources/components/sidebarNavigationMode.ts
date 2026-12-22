export function getSidebarNavigationMode(isAuthenticated: boolean, platform: string): 'slot' | 'drawer' {
    if (platform === 'web' && !isAuthenticated) {
        return 'slot';
    }
    return 'drawer';
}

export function getSessionSidebarWidth(width: number, height: number, browser: boolean): number {
    if (browser && width > height) return Math.max(250, Math.ceil(width / 3));
    return Math.min(Math.max(Math.floor(width * 0.3), 250), 360);
}
