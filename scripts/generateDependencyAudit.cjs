#!/usr/bin/env node
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const root = path.resolve(__dirname, '..');
const output = path.resolve(root, process.argv[2] || 'reports/dependency-audit-current.json');
const pnpm = (arguments) => spawnSync('npx', ['-y', 'pnpm@10.11.0', ...arguments], { cwd: root, encoding: 'utf8' });
const audit = pnpm(['audit', '--json']);
if (audit.error) throw audit.error;
if (!audit.stdout.trim()) throw new Error(`pnpm audit produced no JSON: ${audit.stderr}`);
let report;
try { report = JSON.parse(audit.stdout); } catch { throw new Error(`pnpm audit produced invalid JSON: ${audit.stdout.slice(0, 500)}`); }
const version = pnpm(['--version']);
if (version.status !== 0) throw new Error(`Unable to determine pnpm version: ${version.stderr}`);
const lockfile = path.join(root, 'pnpm-lock.yaml');
report.agenthubEvidence = {
  generatedAt: new Date().toISOString(),
  pnpmVersion: version.stdout.trim(),
  lockfileSha256: crypto.createHash('sha256').update(fs.readFileSync(lockfile)).digest('hex'),
};
fs.mkdirSync(path.dirname(output), { recursive: true });
const temporary = `${output}.${process.pid}.tmp`;
fs.writeFileSync(temporary, `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 });
fs.renameSync(temporary, output);
console.log(JSON.stringify({ output, auditExitCode: audit.status, evidence: report.agenthubEvidence }, null, 2));
