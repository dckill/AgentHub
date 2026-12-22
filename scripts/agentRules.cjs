const fs = require('node:fs');
const path = require('node:path').posix;
const { execFileSync } = require('node:child_process');
const { parse } = require('yaml');

const root = require('node:path').resolve(__dirname, '..');
const entry = /(^|\/)(agents\.md|claude\.md|\.cursorrules|skill\.md)$|\/\.cursor\/rules\/.*\.mdc$|\.claude\/agents\/.*\.md$/i;

function workspaceEntries(indexOnly = false) {
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  const files = new Map();
  const tracked = git('ls-files', '--stage', '-z').split('\0').filter(Boolean);
  for (const row of tracked) {
    const name = row.slice(row.indexOf('\t') + 1);
    if (indexOnly) {
      const symlink = row.startsWith('120000 ');
      files.set(name, () => symlink ? { link: git('show', ':' + name) } : git('show', ':' + name));
    } else {
      files.set(name, null);
    }
  }
  if (!indexOnly) {
    // Local edits include new, non-ignored documents. --index checks only staged blobs.
    for (const name of git('ls-files', '--others', '--exclude-standard', '-z').split('\0').filter(Boolean)) {
      files.set(name, null);
    }
    for (const name of files.keys()) {
      const file = require('node:path').join(root, name);
      files.set(name, () => {
        const stat = fs.lstatSync(file, { throwIfNoEntry: false });
        if (!stat) return undefined;
        return stat.isSymbolicLink() ? { link: fs.readlinkSync(file) } : fs.readFileSync(file, 'utf8');
      });
    }
  }
  return files;
}

function checkEntries(files) {
  const issues = [];
  const names = new Map();
  const visited = new Set();
  function read(name) {
    const value = files.get(name);
    if (typeof value !== 'function') return value;
    const result = value();
    files.set(name, result);
    return result;
  }
  function resolve(name, aliases = new Set()) {
    if (path.isAbsolute(name) || name === '..' || name.startsWith('../')) throw Error('outside checkout: ' + name);
    const parts = name.split('/');
    for (let i = 1; i <= parts.length; i++) {
      const prefix = parts.slice(0, i).join('/');
      const file = read(prefix);
      if (typeof file?.link !== "string") continue;
      if (aliases.has(prefix)) throw Error('symlink cycle: ' + prefix);
      aliases.add(prefix);
      if (path.isAbsolute(file.link)) throw Error('absolute link: ' + prefix);
      return resolve(path.join(path.dirname(prefix), file.link, ...parts.slice(i)), aliases);
    }
    if (read(name) === undefined) throw Error('missing: ' + name);
    return name;
  }
  function visit(input, ancestors = []) {
    const name = resolve(input);
    if (ancestors.includes(name)) throw Error('import cycle: ' + [...ancestors, name].join(' -> '));
    if (visited.has(name)) return;
    visited.add(name);
    const body = read(name);
    if (name.endsWith('/SKILL.md')) {
      const metadata = parse(body.match(/^---\r?\n([\s\S]*?)\r?\n---/u)?.[1] ?? '');
      if (!metadata?.name || !metadata.description) throw Error('invalid skill: ' + name);
      if (names.has(metadata.name)) throw Error('duplicate skill: ' + metadata.name + ' in ' + names.get(metadata.name));
      names.set(metadata.name, name);
    }
    for (const [, ref] of body.matchAll(/^\s*@([^\s]+\.md)\s*$/gm)) {
      try {
        visit(path.isAbsolute(ref) ? ref : path.join(path.dirname(name), ref), [...ancestors, name]);
      } catch (error) {
        issues.push(name + ': ' + error.message);
      }
    }
    // Ordinary links may reference each other. Only @ imports expand context.
    for (const [, ref] of body.matchAll(/\]\(([^\s)#]+)(?:#[^)]*)?\)/g)) {
      if (!/^[a-z]+:/i.test(ref)) resolve(path.isAbsolute(ref) ? ref : path.join(path.dirname(name), ref));
    }
  }
  for (const name of files.keys()) {
    try {
      if (entry.test(name) || /^\.cursor\/rules\/.*\.mdc$/.test(name)) visit(name);
      else if (/(^|\/)\.(claude|agents)\/skills\//.test(name) && typeof read(name)?.link === "string") visit(name + '/SKILL.md');
    } catch (error) {
      issues.push(name + ': ' + error.message);
    }
  }
  return issues;
}

module.exports = { checkEntries, workspaceEntries };
if (require.main === module) {
  const issues = checkEntries(workspaceEntries(process.argv.includes('--index')));
  if (issues.length) {
    console.error(issues.join('\n'));
    process.exitCode = 1;
  }
}
