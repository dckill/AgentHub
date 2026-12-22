#!/usr/bin/env node
const childProcess = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const input = process.argv[2];
if (!input) throw new Error('usage: checkReleaseDependencyAudit.cjs <pnpm-audit.json>');
const report = JSON.parse(fs.readFileSync(input, 'utf8'));
assertValidReport(report);
function assertValidReport(data) {
    if (!data?.metadata?.vulnerabilities || !data.advisories || data.error) throw new Error('Invalid pnpm audit report');
}
const unresolved = Object.entries(report.advisories)
    .filter(([, advisory]) => ['critical', 'high'].includes(advisory.severity))
    .map(([id, advisory]) => ({ id, module: advisory.module_name, severity: advisory.severity }));
const verification = childProcess.spawnSync(process.execPath, ['scripts/verifyImageSizePatch.cjs'], { cwd: path.resolve(__dirname, '..'), encoding: 'utf8' });
const passed = unresolved.length === 0 && verification.status === 0;
console.log(JSON.stringify({ raw: report.metadata?.vulnerabilities, unresolved, patchVerification: verification.status === 0, passed }, null, 2));
process.exitCode = passed ? 0 : 1;
