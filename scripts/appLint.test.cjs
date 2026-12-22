const assert = require('node:assert/strict');
const test = require('node:test');
const { lintSource } = require('./appLint.cjs');

test('business UI forbids platform alerts, untranslated text and labels', async () => {
  const findings = await lintSource('sources/components/Example.tsx', `
    import { Alert as NativeAlert } from 'react-native';
    const ui = <Button title="Save" accessibilityLabel={'保存'}>Press me</Button>;
  `);
  assert.deepEqual(findings.map(f => f.ruleId), [
    'no-restricted-imports', 'agenthub/translated-text', 'agenthub/translated-text', 'agenthub/translated-text',
  ]);
});
test('allows translated labels, punctuation, tests, development screens and modal adapter', async () => {
  assert.deepEqual(await lintSource('sources/components/Item.tsx', '<Button title={t("ok")}>{name} · …</Button>'), []);
  for (const name of ['sources/app/(app)/dev/test.tsx', 'sources/components/Page.test.tsx']) {
    assert.deepEqual(await lintSource(name, '<Text>test</Text>'), []);
  }
  assert.deepEqual(await lintSource('sources/modal/modalPlatform.ts', "import {Alert} from 'react-native'"), []);
});
