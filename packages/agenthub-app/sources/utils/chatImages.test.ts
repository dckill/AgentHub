import { expect, it } from 'vitest';
import { chatImages } from './chatImages';

it('finds local image links, paths in backticks and standalone generated paths once', () => {
    const result = chatImages('看 [预览](./图%20片.png) 和 \x60out/a.webp\x60\n/repo/out/a.webp\n![截图](output/b.jpg)', '/repo');
    expect(result).toEqual(['/repo/图 片.png', '/repo/out/a.webp', '/repo/output/b.jpg']);
});

it('never treats remote, inline, traversal or non-image values as local reads', () => {
    expect(chatImages('![x](https://example.com/a.png)\n../a.png\nfile:///tmp/a.png\nnotes.md\n![x](data:image/png;base64,AAAA)', '/repo')).toEqual([]);
});

it('offers opt-in previews for linked and bare images without duplicating markdown embeds', async () => {
    const { remoteChatImages } = await import('./chatImages');
    const text = '[图](https://host/a.png?sig=123) https://host/chart.webp。![图](https://host/b.jpg) https://x:y@host/private.jpg';
    expect(remoteChatImages(text)).toEqual(['https://host/a.png?sig=123','https://host/chart.webp']);
    expect(chatImages(text, '/repo')).toEqual([]);
});
