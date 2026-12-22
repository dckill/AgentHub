const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawnSync } = require('node:child_process');
const app = path.resolve(__dirname, '../packages/agenthub-app');
const scripts = require('../packages/agenthub-app/package.json').scripts;

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-release-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const log = path.join(dir, 'calls');
  const env = { PATH: dir, HOME: dir, NPM_TOKEN: 'fixture', VERIFY_ATTEMPTS: '1',
    VERIFY_DELAY_SECONDS: '0', LOG: log, STATE: path.join(dir, 'published') };
  // No real package manager, remote CLI, credentials or process manager on PATH.
  for (const tool of ['dirname', 'sleep', 'cp', 'mkdir', 'date', 'tr', 'sed', 'mv']) {
    fs.symlinkSync('/usr/bin/' + tool, path.join(dir, tool));
  }
  fs.symlinkSync(process.execPath, path.join(dir, 'node'));
  for (const tool of ['pnpm', 'npm', 'npx', 'eas']) {
    fs.writeFileSync(path.join(dir, tool), `#!/bin/bash
printf '%s|%s|%s\\n' "$PWD" "${tool}" "$*" >> "$LOG"
case "$*" in
  *whoami*) echo fixture ;;
  *" view "*"dist-tags."*) echo "$VERSION" ;;
  *" view "*) if [[ -f "$STATE" ]]; then echo "$VERSION"; fi ;;
  *" publish "*) : > "$STATE" ;;
  *"vitest"*|*typecheck*) if [[ -n "$FAIL_CHECK" ]]; then exit 13; fi ;;
esac
`, { mode: 0o755 });
  }
  function run(cwd, argv, extra) {
    const result = spawnSync('/bin/bash', argv, { cwd, env: { ...env, ...extra }, encoding: 'utf8', timeout: 5000 });
    return { ...result, calls: fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : [] };
  }
  return { dir, run };
}

test('arm64 production APK archives both timestamped and latest bytes', t => {
  const { dir, run } = fixture(t);
  fs.writeFileSync(path.join(dir, 'app.apk'), 'fake apk');
  const target = path.join(dir, 'artifacts');
  const result = run(dir, [path.resolve(__dirname, 'archive-android.sh'), 'app.apk', target, 'agenthub', 'production', 'arm64-v8a', 'release']);
  assert.equal(result.status, 0, result.stderr);
  const files = fs.readdirSync(target).sort();
  assert.equal(files.length, 2);
  assert.match(files[0], /^agenthub-production-arm64-\d{8}-\d{4}\.apk$/);
  assert.equal(files[1], 'agenthub-production-arm64-latest.apk');
  for (const name of files) assert.equal(fs.readFileSync(path.join(target, name), 'utf8'), 'fake apk');
});

test('Android OTA exports in the app package, with no workflow or upload on failed validation', t => {
  const { run } = fixture(t);
  const success = run(app, ['-c', scripts['ota:production']], { OTA_MESSAGE: 'local update' });
  assert.equal(success.status, 0, success.stderr);
  const eas = success.calls.filter(call => /\|(eas|npx)\|/.test(call));
  assert.deepEqual(eas, [app + '|npx|eas-cli@latest update --channel production --environment production --platform android --message local update --non-interactive']);
  const failed = fixture(t).run(app, ['-c', scripts['ota:production']], { FAIL_CHECK: '1' });
  assert.notEqual(failed.status, 0);
  assert.ok(!failed.calls.some(call => /\|(eas|npx)\|/.test(call)));
});

test('native builds never implicitly submit to stores', t => {
  for (const [name, command] of Object.entries(scripts).filter(([name]) => name.startsWith('release:build:'))) {
    const result = fixture(t).run(app, ['-c', command.replace(/^sh /, '/bin/bash ')]);
    assert.equal(result.status, 0, result.stderr);
    assert.ok(result.calls.some(call => call.includes('|eas|build ')), name);
    assert.doesNotMatch(result.calls.join('\n'), /auto-submit|\|eas\|submit/);
  }
});

for (const [tag, version, fail] of [['beta', '1.2.0-beta.1'], ['latest', '1.2.0'], ['beta', '1.2.0-beta.1', true], ['latest', '1.2.0-beta.1', true]]) {
  test('publish ' + version + ' as ' + tag + (fail ? ' rejects invalid release' : ''), t => {
    const { dir, run } = fixture(t);
    const cli = path.join(dir, 'packages/agenthub-cli');
    fs.mkdirSync(cli, { recursive: true });
    fs.writeFileSync(path.join(cli, 'package.json'), JSON.stringify({ name: '@artsum/agenthub', version }));
    fs.copyFileSync(path.resolve(__dirname, '../publish-cli-npm.sh'), path.join(dir, 'publish.sh'));
    const result = run(dir, ['publish.sh', '--tag=' + tag], { VERSION: version, FAIL_CHECK: fail && tag === 'beta' ? '1' : '' });
    const published = result.calls.filter(line => line.includes(' publish '));
    if (fail) {
      assert.notEqual(result.status, 0);
      assert.deepEqual(published, []);
    } else {
      assert.equal(result.status, 0, result.stderr);
      assert.equal(published.length, 1);
      assert.ok(published[0].includes('--tag ' + tag + ' '));
      assert.ok(result.calls.some(line => line.endsWith('dist-tags.' + tag)));
    }
  });
}
