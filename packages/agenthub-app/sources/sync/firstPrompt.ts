/** A spawn acknowledgement can precede the encrypted session snapshot. */
export async function deliverFirstPrompt(options: {
    ready: () => boolean;
    refresh: () => Promise<unknown>;
    current: () => boolean;
    send: () => Promise<{ sent: boolean }>;
}): Promise<boolean> {
    for (const delay of [0, 300, 900]) {
        if (!options.current()) return false;
        if (options.ready()) break;
        if (delay) await new Promise(resolve => setTimeout(resolve, delay));
        if (!options.current()) return false;
        await options.refresh();
    }
    if (!options.current() || !options.ready()) return false;
    const { sent } = await options.send();
    return options.current() && sent;
}

type Launch = { key: string; id: string; directory: string; expires: number };

export function readLaunch(raw: string | undefined, key: string, now: number): Launch | null {
    if (!raw) return null;
    try {
        const record = JSON.parse(raw);
        if (record?.key !== key || !Number.isFinite(record.expires) || record.expires <= now
            || typeof record.id !== 'string' || !record.id
            || typeof record.directory !== 'string' || !record.directory) return null;
        return record;
    } catch { return null; }
}
