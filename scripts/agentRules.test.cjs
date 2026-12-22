const assert = require('node:assert/strict');
const test = require('node:test');
const { checkEntries, workspaceEntries } = require('./agentRules.cjs');

test('rule imports and skill aliases resolve within a clean checkout', () => {
  assert.deepEqual(checkEntries(workspaceEntries()), []);
});

test('rejects broken, circular, escaping and local-only imports, including through directory aliases', () => {
  const entries = new Map([
    ['CLAUDE.md', '@other.md\n@local.md\n'],
    ['other.md', '@CLAUDE.md'],
    ['.claude/skills/x', { link: '../../.agents/skills/missing' }],
    ['cli/.cursorrules', { link: '../b' }],
    ['b', { link: 'cli/.cursorrules' }],
    ['server/.cursorrules', { link: '../../outside' }],
  ]);
  const issues = checkEntries(entries).join('\n');
  for (const ref of ['CLAUDE.md', 'local.md', 'skills/missing', 'cli/.cursorrules', 'outside']) {
    assert.ok(issues.includes(ref), issues);
  }
});

test('counts one skill per canonical path but rejects duplicate names', () => {
  const skill = '---\nname: dev\ndescription: Development\n---\n';
  const entries = new Map([
    ['.agents/skills/dev/SKILL.md', skill],
    ['.claude/skills/dev', { link: '../../.agents/skills/dev' }],
  ]);
  assert.deepEqual(checkEntries(entries), []);
  entries.set('.claude/skills/nested/dev/SKILL.md', skill);
  assert.match(checkEntries(entries).join('\n'), /dev/);
});
