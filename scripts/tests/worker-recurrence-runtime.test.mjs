import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import ts from 'typescript';

const root = fileURLToPath(new URL('../../', import.meta.url));
test('tsc worker recurrence leaf loads in native Node and retains its period budget', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'worker-recurrence-'));
  try {
    const entry = path.join(dir, 'boundedRRuleIterator.mjs');
    writeFileSync(entry, ts.transpileModule(readFileSync(path.join(root, 'shared/utils/boundedRRuleIterator.ts'), 'utf8'), {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
    }).outputText);
    execFileSync(process.execPath, [path.join(root, 'shared/bundleBoundedRecurrenceRuntime.mjs'), entry]);
    const rrule = fileURLToPath(new URL('../../node_modules/rrule/dist/es5/rrule.js', import.meta.url));
    execFileSync(process.execPath, ['--input-type=module', '-e', `
      import assert from 'node:assert/strict';
      import rrule from ${JSON.stringify(rrule)};
      import { iterateRRuleBounded, RecurrencePeriodLimitError } from ${JSON.stringify(new URL('file://' + entry).href)};
      const rule = new rrule.RRule({ freq: rrule.RRule.MONTHLY, dtstart: new Date('2000-01-01Z'), bymonth: 2, bymonthday: 30 });
      let remaining = 5;
      assert.throws(() => iterateRRuleBounded(rule.options, { accept: () => true, getValue: () => [] }, () => {
        if (remaining-- === 0) throw new RecurrencePeriodLimitError();
      }), RecurrencePeriodLimitError);
      assert.equal(remaining, -1);
    `]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
