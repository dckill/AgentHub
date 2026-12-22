import { resolveSessionFilePath } from './sessionFileLinks';
import { classifyFilePreview } from './filePreviewPolicy';

/** Discover references only. File contents are requested on an explicit tap. */
export function chatImages(text: string, root?: string | null): string[] {
    if (!root) return [];
    const paths = new Set<string>();
    const pattern = /\[[^\]\n]*\]\(([^)\n]+)\)|\x60([^\x60\n]+)\x60|(?:^|[\s：:，。])((?:\.?\/|[A-Za-z]:[\\/])?[^\s\x60，。；！？<>()[\]]+\.(?:png|jpe?g|gif|webp|bmp|ico))(?=$|[\s，。；！？,;)])/gim;
    for (const match of text.matchAll(pattern)) {
        let value = (match[1] ?? match[2] ?? match[3]).trim();
        try { value = decodeURIComponent(value.replace(/^<|>$/g, '').split(/[?#]/)[0]); } catch { continue; }
        if (/^(?:[a-z]+:|\/\/)/i.test(value) && !/^[a-z]:[\\/]/i.test(value)) continue;
        if (value.includes('\0') || classifyFilePreview(value).kind !== 'image') continue;
        const link = resolveSessionFilePath(value, root);
        if (link?.withinSessionRoot) paths.add(link.absolutePath);
        if (paths.size === 12) break;
    }
    return [...paths];
}

/** Ordinary links must not contact their hosts until the reader chooses to preview. */
export function remoteChatImages(text: string): string[] {
    const urls = new Set<string>();
    for (const match of text.matchAll(/!\[[^\]\n]*\]\([^)]+\)|https?:\/\/[^\s<>()\x60，。；！？]+/gi)) {
        if (match[0].startsWith('!')) continue;
        try {
            const url = new URL(match[0].replace(/[.,;]+$/, ''));
            if (!url.username && !url.password && /\.(?:png|jpe?g|webp|gif|bmp|ico)$/i.test(url.pathname)) {
                urls.add(url.href);
            }
        } catch { continue; }
        if (urls.size === 6) break;
    }
    return [...urls];
}
