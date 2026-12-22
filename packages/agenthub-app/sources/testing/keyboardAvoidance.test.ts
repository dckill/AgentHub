import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';

const read = (file: string) => readFileSync(join(__dirname, '..', file + '.tsx'), 'utf8');

it.each(['DesktopSessionsSheet', 'ChoiceSheet'])('keeps %s above the keyboard inside its own modal', (name) => {
    const sheet = read('components/' + name);
    expect(sheet).toContain("from 'react-native-keyboard-controller'");
    expect(sheet).toMatch(/<Modal[\s\S]*?<KeyboardAvoidingView[^>]*automaticOffset[^>]*behavior="padding"/);
    expect(sheet).toContain('flexShrink: 1');
});

it('keeps the multiline takeover composer outside the shrinking history', () => {
    const pane = read('components/DesktopPreviewPane');
    expect(pane).toMatch(/<\/ScrollView>[\s\S]*<TextInput\s+multiline[\s\S]*onPress=\{submit\}/);
    expect(pane).toContain('compact');
    expect(pane).toContain('flexShrink: 1');
});

it.each(['artifacts/new', 'artifacts/edit/[id]', 'restore/manual'])(
    'scrolls the focused field into view in %s',
    (route) => {
        const source = read('app/(app)/' + route);
        expect(source).toMatch(/<KeyboardFormScrollView[\s\S]*<TextInput[\s\S]*<\/KeyboardFormScrollView>/);
        expect(source).not.toContain('KeyboardWrapper');
    },
);

it('limits keyboard avoidance in settings to the credential form', () => {
    expect(read('app/(app)/settings/credentials/edit')).toMatch(
        /<KeyboardAvoidingView[^>]*automaticOffset[\s\S]*<SettingsPage/,
    );
});
