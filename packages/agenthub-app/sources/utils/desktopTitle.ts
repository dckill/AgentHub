// Keep user-written titles, discard shell prompts, paths, metadata and provider wrapper text.
export function desktopTitle(value?: string | null, cwd?: string) {
    const root = cwd?.replace(/[\\/]+$/, '');
    for (const raw of (value ?? '').slice(0, 4096).split(/\r?\n/)) {
        const line = raw.trim().replace(/^#+\s*/, '');
        if (!line || line === cwd || line === root?.split(/[\\/]/).pop()) continue;
        if (
            /^(?:[~./\\]|[a-z]:[\\/]|ps\s+|\$\s|[\[<{]|https?:|[\da-f-]{20,}$|(?:git|npm|pnpm|npx|cd|ls|node|bash|python3?|codex|claude)\s|(?:cwd|workdir|environment|AGENTS\.md|files mentioned|my request|instructions)\b)/i.test(
                line,
            )
        )
            continue;
        if (/^[\w.-]+[\\/][^\s]+$/.test(line)) continue;
        return Array.from(line.replace(/\s+/g, ' ')).slice(0, 72).join('');
    }
    return '';
}
export function recentDesktopTitle(messages: readonly { role: string; text: string }[], cwd?: string) {
    for (const m of messages.slice(-12).reverse()) {
        if (m.role !== 'user') continue;
        const title = desktopTitle(m.text, cwd);
        if (title && !/^(继续|好的?|可以|ok|yes|continue)[!！。.]*$/i.test(title)) return title;
    }
    return '';
}
