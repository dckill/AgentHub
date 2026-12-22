import { expect, it } from 'vitest';
import { en as defaults } from '@/text/_default';
import { en } from '@/text/translations/en';
import { SUPPORTED_TRANSLATION_LANGUAGE_CODES } from '@/text/_all';
import { loadTranslation } from '@/text/translationLoader.web';
import { loadTranslation as nativeTranslation } from '@/text/translationLoader';
import { findLanguageByCode, getLanguageDisplayName, LANGUAGES } from '@/constants/Languages';
import { loadChangelogLocale } from '@/changelog/loader.web';

const example = {
    activeCount: 2,
    officialCount: 3,
    code: 'ok',
    currentVersion: '1',
    requiredVersion: '2',
    enabled: true,
    feature: 'test',
    field: 'name',
    max: 100,
    min: 0,
    message: 'test',
    reason: 'offline',
    seconds: 5,
    status: 'online',
    active: 2,
    failed: 1,
    paused: 0,
    age: 30,
    agent: 'Codex',
    attempt: 1,
    total: 12,
    basename: '图.png',
    buckets: 3,
    cmd: 'ls',
    command: 'ls',
    completed: 1,
    percent: 25,
    count: 2,
    duration: 12,
    file: '图.png',
    fileName: '图.png',
    size: '200 KB',
    folder: 'src',
    goal: 'check',
    host: 'Devbox',
    icon: 'folder',
    id: 'test-id',
    index: 1,
    label: 'Test',
    loaded: 1,
    login: 'name',
    machine: 'dev',
    mode: 'read',
    name: '测试',
    path: '/repo',
    modified: '12:00',
    online: 2,
    pattern: '*.png',
    query: '图',
    reports: 2,
    input: 1200,
    output: 10,
    service: 'test',
    share: 'demo',
    skill: 'demo',
    staged: 1,
    unstaged: 0,
    subject: 'test',
    hash: 'a01',
    time: '12:00',
    token: 'example',
    tokens: 1000,
    used: 3,
    value: 25,
    unit: 'MB',
    version: '1.0',
    worktree: 'repo',
    branch: 'main',
};

function checkLabels(labels: object, prefix: string) {
    for (const [key, label] of Object.entries(labels)) {
        const path = prefix + '.' + key;
        if (typeof label === 'object' && label) checkLabels(label, path);
        if (typeof label !== 'function') continue;
        for (const count of [0, 1, 2, 5, 21]) {
            const rendered = label({ ...example, count });
            expect(typeof rendered, path).toBe('string');
            expect(rendered, path).not.toMatch(/undefined|NaN|\[object Object\]/);
        }
    }
}

it('renders English and fallback labels with empty, singular and plural counts', () => {
    checkLabels(en, 'en');
    checkLabels(defaults, 'fallback');
});
it.each(SUPPORTED_TRANSLATION_LANGUAGE_CODES)('loads matching native and web labels for %s', async (code) => {
    const labels = await loadTranslation(code);
    const native = await nativeTranslation(code);
    expect(labels.common.retry).toEqual(native.common.retry);
    expect(labels.status.searchSessions).toBeTruthy();
    checkLabels(labels, code);
});
it('keeps Chinese release versions and language choices consistent', async () => {
    const [zh, english] = await Promise.all([loadChangelogLocale('zh-Hans'), loadChangelogLocale('en')]);
    expect(zh.entries.map((e) => e.version)).toEqual(english.entries.map((e) => e.version));
    for (const language of LANGUAGES) {
        expect(findLanguageByCode(language.code)).toEqual(language);
        expect(getLanguageDisplayName(language)).toContain(language.name);
    }
});

function translationShape(labels: object): Record<string, unknown> {
    return Object.fromEntries(
        Object.entries(labels).map(([key, value]) => [
            key,
            value && typeof value === 'object' ? translationShape(value) : typeof value,
        ]),
    );
}

it.each(SUPPORTED_TRANSLATION_LANGUAGE_CODES)(
    'preserves every key and parameterized leaf on both platforms for %s',
    async (code) => {
        const [native, web] = await Promise.all([nativeTranslation(code), loadTranslation(code)]);
        const expected = translationShape(defaults);
        expect(translationShape(native)).toEqual(expected);
        expect(translationShape(web)).toEqual(expected);
        expect(native).toEqual(web);
    },
);
