const { execFileSync } = require('node:child_process');
const { createRequire } = require('node:module');
const fs = require('node:fs');
const path = require('node:path');
const app = path.resolve(__dirname, '../packages/agenthub-app');
const fromApp = createRequire(path.join(app, 'package.json'));
const { ESLint } = fromApp('eslint');
const eslint = new ESLint({ cwd: app });

async function lintSource(filePath, source) {
  const [result] = await eslint.lintText(source, { filePath, warnIgnored: false });
  return result?.messages ?? [];
}

function changedFiles(base = 'HEAD') {
  const git = (...args) => execFileSync('git', args, { cwd: app, encoding: 'utf8' }).split('\0').filter(Boolean);
  const files = [
    ...git('diff', '--name-only', '--relative', '--diff-filter=ACMR', '-z', base, '--', 'sources'),
    ...git('ls-files', '--others', '--exclude-standard', '-z', '--', 'sources'),
  ];
  return [...new Set(files)].filter(name => /\.tsx?$/.test(name) && fs.lstatSync(path.join(app, name)).isFile());
}

async function main() {
  const prettier = fromApp('prettier');
  const format = process.argv.includes('--format');
  const files = changedFiles(process.env.AGENTHUB_LINT_BASE);
  for (const file of files) {
    const filePath = path.join(app, file);
    const text = fs.readFileSync(filePath, 'utf8');
    if (format) {
      const options = await prettier.resolveConfig(filePath);
      if (!(await prettier.check(text, { ...options, filepath: filePath }))) {
        console.error('Prettier: ' + file);
        process.exitCode = 1;
      }
    } else {
      for (const finding of await lintSource(file, text)) {
        console.error(file + ':' + finding.line + ':' + finding.column, finding.message);
        process.exitCode = 1;
      }
    }
  }
  console.log(format ? 'Prettier' : 'ESLint', files.length, 'changed App source files');
}
module.exports = { lintSource, changedFiles };
if (require.main === module) main().catch(error => { console.error(error); process.exitCode = 1; });
