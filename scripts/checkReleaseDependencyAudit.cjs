#!/usr/bin/env node
const childProcess = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const input = process.argv[2];
if (!input) throw new Error('usage: checkReleaseDependencyAudit.cjs <pnpm-audit.json>');
const report = JSON.parse(fs.readFileSync(input, 'utf8'));
const allowedPatchedHigh = new Set(['1138808', '1138809']);
const advisories = report.advisories || {};
const unresolved = Object.entries(advisories)
    .filter(([id, advisory]) => advisory?.severity === 'critical' || (advisory?.severity === 'high' && !allowedPatchedHigh.has(String(id))) )
    .map(([id, advisory]) => ({ id, module: advisory.module_name, severity: advisory.severity }));
const requiredPatched = [...allowedPatchedHigh];
const presentPatched = requiredPatched.every((id) => advisories[id]?.module_name === 'image-size' && advisories[id]?.severity === 'high');
const verification = childProcess.spawnSync(process.execPath, ['scripts/verifyImageSizePatch.cjs'], { cwd: path.resolve(__dirname, '..'), encoding: 'utf8' });
const passed = unresolved.length === 0 && presentPatched && verification.status === 0;
console.log(JSON.stringify({ raw: report.metadata?.vulnerabilities, patchedAdvisories: requiredPatched, unresolved, patchVerification: verification.status === 0, passed }, null, 2));
process.exitCode = passed ? 0 : 1;
