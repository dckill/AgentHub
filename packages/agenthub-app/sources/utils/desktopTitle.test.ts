import { expect, it } from 'vitest';
import { desktopTitle, recentDesktopTitle } from './desktopTitle';
it.each([
    'C:\\Users\\dev\\repo',
    '~/projects/test',
    '/work/demo',
    'repo',
    'PS C:\\dev> npm install',
    '82d7d690-a848-40c1-a0dd-a2701986dd51',
    'git pull',
])('filters non-descriptive desktop titles %s', (value) => {
    expect(desktopTitle(value, '/work/repo')).toBe('');
});
it('uses the latest meaningful user prompt while ignoring tool output and short confirmations', () => {
    expect(
        recentDesktopTitle([
            { role: 'user', text: '先查版本' },
            { role: 'user', text: '## My request:\n请检查历史会话丢失' },
            { role: 'assistant', text: '开始排查' },
            { role: 'user', text: '继续' },
        ]),
    ).toBe('请检查历史会话丢失');
});
