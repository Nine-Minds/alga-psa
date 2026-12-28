import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import tsParser from '@typescript-eslint/parser';
import { RuleTester } from 'eslint';
import uiBackNav from './ui-back-nav.js';
import uiListSpacing from './ui-list-spacing.js';
import uiPageHeading from './ui-page-heading.js';
import uiRawButton from './ui-raw-button.js';
import uiSettingsGroup from './ui-settings-group.js';
import uiViewSwitcherClass from './ui-view-switcher-class.js';

RuleTester.describe = describe;
RuleTester.it = it;

const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), '__fixtures__/ui-chrome');
const options = [{ baselineFile: path.join(FIXTURES, 'baseline.json') }];

const ruleTester = new RuleTester({
  languageOptions: {
    parser: tsParser,
    parserOptions: { ecmaFeatures: { jsx: true } },
  },
});

for (const { name, rule, fixture, count, occurrence, dir = '.' } of [
  { name: 'ui-back-nav', rule: uiBackNav, fixture: 'back-nav', count: 11, occurrence: '<a href="/msp">← Home</a>' },
  { name: 'ui-list-spacing', rule: uiListSpacing, fixture: 'list-spacing', count: 10, occurrence: '<ListPage className="p-6" />' },
  { name: 'ui-page-heading', rule: uiPageHeading, fixture: 'page-heading', count: 2, occurrence: '<h1>Extra</h1>' },
  { name: 'ui-raw-button', rule: uiRawButton, fixture: 'raw-button', count: 2, occurrence: '<button>Extra</button>' },
  { name: 'ui-settings-group', rule: uiSettingsGroup, fixture: 'settings-group', count: 5, occurrence: '<h2>Extra</h2>', dir: 'components/settings' },
  { name: 'ui-view-switcher-class', rule: uiViewSwitcherClass, fixture: 'view-switcher-class', count: 10, occurrence: '<ViewSwitcher className="bg-white" />' },
]) {
  const filename = path.join(FIXTURES, dir, `${fixture}.fixture.tsx`);
  const code = fs.readFileSync(filename, 'utf8');
  const clean = fs.readFileSync(path.join(FIXTURES, 'clean.fixture.tsx'), 'utf8');
  const cleanFile = path.join(FIXTURES, dir, 'clean.fixture.tsx');
  const extra = `const extra = ${occurrence};\n`;
  const lineCount = code.split('\n').length;

  ruleTester.run(name, rule, {
    valid: [
      { name: 'shared controls and look-alikes are not counted', code: clean, filename: cleanFile, options },
      { name: 'count equals the ceiling', code, filename, options },
    ],
    invalid: [
      {
        name: 'one more than the ceiling is reported on the surplus element',
        code: `${code}${extra}`,
        filename,
        options,
        errors: [{ messageId: 'overCeiling', data: { count: count + 1, ceiling: count }, line: lineCount }],
      },
      {
        name: 'fewer than the ceiling asks to lower the baseline',
        code: 'export {};',
        filename,
        options,
        errors: [{ messageId: 'staleBaseline', data: { count: 0, ceiling: count }, line: 1 }],
      },
      {
        name: 'a file outside the baseline has a ceiling of zero',
        code: `${clean}${extra}`,
        filename: cleanFile,
        options,
        errors: [{ messageId: 'overCeiling', data: { count: 1, ceiling: 0 } }],
      },
      {
        name: 'collect mode reports every occurrence',
        code,
        filename,
        options: [{ collect: true }],
        errors: Array.from({ length: count }, () => ({ messageId: 'found' })),
      },
    ],
  });
}

ruleTester.run('ui-list-spacing outside list pages', uiListSpacing, {
  valid: [
    {
      name: 'a page without the list page frame is not counted',
      code: 'const card = <div className="p-6 gap-4" />;',
      filename: path.join(FIXTURES, 'dashboard.fixture.tsx'),
      options,
    },
  ],
  invalid: [],
});

ruleTester.run('ui-settings-group outside settings', uiSettingsGroup, {
  valid: [
    {
      name: 'a card title on another page is not counted',
      code: 'const card = <CardTitle>Open tickets</CardTitle>;',
      filename: path.join(FIXTURES, 'dashboard.fixture.tsx'),
      options,
    },
  ],
  invalid: [],
});

it('the failure message links to the guideline section of the rule', () => {
  const link = (rule) => rule.meta.messages.overCeiling.match(/design_guidelines\.md#[\w-]+/)[0];
  assert.equal(link(uiRawButton), 'design_guidelines.md#page-chrome');
  assert.equal(link(uiViewSwitcherClass), 'design_guidelines.md#view-switcher');
});
