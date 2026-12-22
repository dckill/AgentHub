#!/usr/bin/env node
const fs = require('node:fs');
const crypto = require('node:crypto');
const path = require('node:path');

const SEVERITIES = ['info', 'low', 'moderate', 'high', 'critical'];

function summarizeAudit(report) {
  const vulnerabilities = report?.metadata?.vulnerabilities;
  if (!vulnerabilities || typeof vulnerabilities !== 'object') {
    throw new Error('audit report metadata.vulnerabilities is required');
  }
  const normalized = Object.fromEntries(SEVERITIES.map((severity) => [severity, Number(vulnerabilities[severity] || 0)]));
  if (Object.values(normalized).some((value) => !Number.isInteger(value) || value < 0)) {
    throw new Error('audit vulnerability counts must be non-negative integers');
  }
  return {
    dependencies: Number(report.metadata.dependencies || report.metadata.totalDependencies || 0),
    vulnerabilities: normalized,
  };
}

function evaluateThreshold(summary, threshold = 'high') {
  const index = SEVERITIES.indexOf(threshold);
  if (index < 0) throw new Error(`unsupported threshold: ${threshold}`);
  return SEVERITIES.slice(index).every((severity) => summary.vulnerabilities[severity] === 0);
}

function verifyEvidence(report, { lockfilePath, now = Date.now(), maxAgeMs = 7 * 24 * 60 * 60 * 1000 } = {}) {
  const evidence = report?.agenthubEvidence;
  if (!evidence || typeof evidence !== 'object') throw new Error('audit report agenthubEvidence is required');
  if (typeof evidence.generatedAt !== 'string' || !Number.isFinite(Date.parse(evidence.generatedAt))) throw new Error('audit evidence generatedAt is required');
  if (now - Date.parse(evidence.generatedAt) > maxAgeMs) throw new Error('audit evidence is stale');
  if (typeof evidence.pnpmVersion !== 'string' || !evidence.pnpmVersion) throw new Error('audit evidence pnpmVersion is required');
  if (!lockfilePath) throw new Error('lockfilePath is required for audit evidence validation');
  const digest = crypto.createHash('sha256').update(fs.readFileSync(lockfilePath)).digest('hex');
  if (evidence.lockfileSha256 !== digest) throw new Error('audit evidence lockfile digest does not match');
  return { generatedAt: evidence.generatedAt, pnpmVersion: evidence.pnpmVersion, lockfileSha256: digest };
}

if (require.main === module) {
  const input = process.argv[2];
  const threshold = process.argv[3] || 'high';
  const lockfile = process.argv[4];
  if (!input) {
    console.error('usage: checkDependencyAudit.cjs <pnpm-audit.json> [threshold]');
    process.exit(2);
  }
  const report = JSON.parse(fs.readFileSync(input, 'utf8'));
  const summary = summarizeAudit(report);
  const evidence = lockfile ? verifyEvidence(report, { lockfilePath: path.resolve(lockfile) }) : undefined;
  console.log(JSON.stringify({ ...summary, threshold, evidence, passed: evaluateThreshold(summary, threshold) }, null, 2));
  process.exitCode = evaluateThreshold(summary, threshold) ? 0 : 1;
}

module.exports = { summarizeAudit, evaluateThreshold, verifyEvidence };
