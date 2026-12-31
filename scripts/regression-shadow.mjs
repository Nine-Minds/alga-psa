#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { resolveBase } from './ci/resolve-base.mjs';
import { scoreRegression, summary } from './lib/regression-observation.mjs';

const root = process.cwd();
const { GITHUB_RUN_ID: runId, GITHUB_RUN_ATTEMPT, GITHUB_STEP_SUMMARY, GITHUB_EVENT_NAME, PR_BASE_SHA, PR_HEAD_SHA, PUSH_BEFORE_SHA } = process.env;
const revision = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
const candidate = { revision, runId, runAttempt: Number(GITHUB_RUN_ATTEMPT) };
const directory = 'test-results/regression-shadow';
mkdirSync(directory, { recursive: true });
const write = (file, data) => writeFileSync(path.join(directory, file), JSON.stringify(data, null, 2) + '\n');

if (process.argv[2] === 'plan') {
  const { planRegression } = await import('./lib/regression-impact.mjs');
  const base = resolveBase({ eventName: GITHUB_EVENT_NAME, prBaseSha: PR_BASE_SHA, prHeadSha: PR_HEAD_SHA, pushBeforeSha: PUSH_BEFORE_SHA }, root);
  const plan = planRegression({ root, base, ...candidate });
  write('plan.json', plan);
  for (const [name, lane] of Object.entries(plan.lanes)) {
    console.log(name, lane.plans.dependency.length, 'of', lane.rows.length, lane.fallback || 'dependency plan');
  }
} else if (process.argv[2] === 'score') {
  const input = 'test-results/shadow-input';
  const plan = JSON.parse(readFileSync(path.join(input, 'regression-shadow-plan/plan.json'), 'utf8'));
  const report = scoreRegression({ plan, input, root, candidate });
  write('comparison.json', report);
  const output = summary(report);
  console.log(output);
  if (GITHUB_STEP_SUMMARY) appendFileSync(GITHUB_STEP_SUMMARY, output);
} else {
  throw new Error('Expected plan or score');
}
