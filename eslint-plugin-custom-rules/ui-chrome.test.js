import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import tsParser from '@typescript-eslint/parser';
import { ESLint, RuleTester } from 'eslint';
import uiBackNav from './ui-back-nav.js';
import uiControlSize from './ui-control-size.js';
import uiCreateButton from './ui-create-button.js';
import uiDialogFooter from './ui-dialog-footer.js';
import uiDialogHeading from './ui-dialog-heading.js';
import uiEditorLook from './ui-editor-look.js';
import uiErrorText from './ui-error-text.js';
import uiListSpacing from './ui-list-spacing.js';
import uiListFilter from './ui-list-filter.js';
import uiListViewControl from './ui-list-view-control.js';
import uiNativeDate from './ui-native-date.js';
import uiOverlaySpacing from './ui-overlay-spacing.js';
import uiPaddingName, { PADDING_NAMES } from './ui-padding-name.js';
import uiPageHeading from './ui-page-heading.js';
import uiPageSpacing from './ui-page-spacing.js';
import uiRawButton from './ui-raw-button.js';
import uiRawChoice from './ui-raw-choice.js';
import uiRawLabel from './ui-raw-label.js';
import uiRawNumberField from './ui-raw-number-field.js';
import uiRecordSpacing from './ui-record-spacing.js';
import uiRequiredMark from './ui-required-mark.js';
import uiRoutePageEdge from './ui-route-page-edge.js';
import uiSettingsGroup from './ui-settings-group.js';
import uiSettingsSpacing from './ui-settings-spacing.js';
import uiTableColumnFixedWidth from './ui-table-column-fixed-width.js';
import uiTableColumnKind from './ui-table-column-kind.js';
import uiTableColumnPercent from './ui-table-column-percent.js';
import uiTypeface from './ui-typeface.js';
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
  { name: 'ui-create-button', rule: uiCreateButton, fixture: 'create-button', count: 11, occurrence: '<Button>+ Extra</Button>' },
  { name: 'ui-dialog-footer', rule: uiDialogFooter, fixture: 'dialog-footer', count: 6, occurrence: '<DialogFooter />' },
  { name: 'ui-dialog-heading', rule: uiDialogHeading, fixture: 'dialog-heading', count: 7, occurrence: '<Dialog><h3>Extra</h3></Dialog>' },
  { name: 'ui-editor-look', rule: uiEditorLook, fixture: 'editor-look', count: 4, occurrence: '<TextEditor className="[&_.bn-editor]:p-0" />' },
  { name: 'ui-error-text', rule: uiErrorText, fixture: 'error-text', count: 10, occurrence: '<p role="alert" className="text-red-600">Extra</p>' },
  { name: 'ui-list-filter', rule: uiListFilter, fixture: 'list-filter', count: 7, occurrence: '<SearchInput />' },
  { name: 'ui-list-view-control', rule: uiListViewControl, fixture: 'list-view-control', count: 6, occurrence: '<ViewDensityControl />' },
  { name: 'ui-overlay-spacing', rule: uiOverlaySpacing, fixture: 'overlay-spacing', count: 8, occurrence: '<Dialog className="p-6" />' },
  { name: 'ui-page-heading', rule: uiPageHeading, fixture: 'page-heading', count: 2, occurrence: '<h1>Extra</h1>' },
  { name: 'ui-page-spacing', rule: uiPageSpacing, fixture: 'page-spacing', count: 6, occurrence: '<div className="p-6" />' },
  { name: 'ui-raw-button', rule: uiRawButton, fixture: 'raw-button', count: 2, occurrence: '<button>Extra</button>' },
  { name: 'ui-raw-label', rule: uiRawLabel, fixture: 'raw-label', count: 3, occurrence: '<label>Extra</label>' },
  { name: 'ui-required-mark', rule: uiRequiredMark, fixture: 'required-mark', count: 4, occurrence: '<b>*</b>' },
  { name: 'ui-settings-group', rule: uiSettingsGroup, fixture: 'settings-group', count: 10, occurrence: '<h2>Extra</h2>', dir: 'components/settings' },
  { name: 'ui-settings-group by SettingsSection', rule: uiSettingsGroup, fixture: 'uses-settings-section', count: 3, occurrence: '<h4>Extra</h4>', dir: 'elsewhere' },
  { name: 'ui-settings-group by SettingsPart', rule: uiSettingsGroup, fixture: 'uses-settings-part', count: 1, occurrence: '<h4>Extra</h4>', dir: 'elsewhere' },
  { name: 'ui-table-column-fixed-width', rule: uiTableColumnFixedWidth, fixture: 'table-column', count: 6, occurrence: "{ title: 'Extra', dataIndex: 'x', width: '90px' }" },
  { name: 'ui-typeface', rule: uiTypeface, fixture: 'typeface', count: 14, occurrence: '<i className="font-mono" />' },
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

const fixtureCase = (name) => {
  const filename = path.join(FIXTURES, `${name}.fixture.tsx`);
  return { code: fs.readFileSync(filename, 'utf8'), filename };
};

for (const [name, rule, fixture, count] of [
  ['ui-list-spacing', uiListSpacing, 'list-spacing', 10],
  ['ui-record-spacing', uiRecordSpacing, 'record-spacing', 6],
  ['ui-settings-spacing', uiSettingsSpacing, 'settings-spacing', 7],
]) {
  ruleTester.run(`${name} has no baseline`, rule, {
    valid: [{ name: 'shared controls and look-alikes', ...fixtureCase('clean') }],
    invalid: [{
      name: 'reports every occurrence',
      ...fixtureCase(fixture),
      errors: Array.from({ length: count }, () => ({ messageId: 'found' })),
    }],
  });
}

ruleTester.run('ui-list-spacing and a class kept away from its element', uiListSpacing, {
  valid: [
    ['an icon takes its size from a constant', 'const ICON = "h-8 w-8";', '<Mail className={ICON} />'],
    ['a constant that no className takes', 'const KEY = "p-6";', '<Mail id={KEY} />'],
  ].map(([name, before, jsx]) => ({ name, code: `${before} const a = <ListPage>${jsx}</ListPage>;` })),
  invalid: [
    ['a conditional constant', 'const ROW = compact ? "p-2" : "";', '<div className={ROW} />'],
    ['a constant that two elements share', 'const ROW = "p-2";', '<div className={ROW}><p className={ROW} /></div>'],
    ['a joined list', 'const ROW = ["p-2", warn && "flex"].filter(Boolean).join(" ");', '<div className={ROW} />'],
    ['a helper', 'const look = (kind) => { return { row: "p-2" }; };', '<div className={look(1).row} />'],
    ['an object that is spread', 'const row = { className: "p-2" };', '<div {...row} />'],
  ].map(([name, before, jsx]) => ({ name, code: `${before} const a = <ListPage>${jsx}</ListPage>;`, errors: [{ messageId: 'found' }] })),
});

ruleTester.run('ui-list-spacing and the height of a picture', uiListSpacing, {
  valid: [
    ['an icon as tall as it is wide', '<Mail className="h-8 w-8" />'],
    ['an icon behind a variant', '<Mail className="sm:h-10 sm:w-10" />'],
    ['an image', '<img className="h-10 w-auto" />'],
  ].map(([name, jsx]) => ({ name, code: `const a = <ListPage>${jsx}</ListPage>;` })),
  invalid: [
    ['an icon of another width', '<Mail className="h-8 w-6" />'],
    ['a smallest height', '<Mail className="min-h-8 w-8" />'],
    ['a placeholder', '<Skeleton className="h-8 w-8" />'],
    ['an element of the page', '<span className="h-8 w-8" />'],
    ['a component that holds something', '<Avatar className="h-8 w-8">A</Avatar>'],
  ].map(([name, jsx]) => ({ name, code: `const a = <ListPage>${jsx}</ListPage>;`, errors: [{ messageId: 'found' }] })),
});

ruleTester.run('ui-list-spacing and a control height in px or rem', uiListSpacing, {
  valid: ['min-h-[3.25rem]', 'h-[30rem]', 'min-h-[40.625rem]', 'h-[0rem]', 'max-h-[2rem]', 'h-[calc(100vh-17rem)]'].map((name) => ({
    name: `no control: ${name}`, code: `const a = <ListPage><div className="${name}" /></ListPage>;`,
  })),
  invalid: ['h-[34px]', 'h-[2.125rem]', 'min-h-[2.5rem]', 'sm:!h-[.9rem]', 'h-[3rem]', 'h-[2em]'].map((name) => ({
    name, code: `const a = <ListPage><div className="${name}" /></ListPage>;`, errors: [{ messageId: 'found' }],
  })),
});

const fix = (line, what, element, text) => ({ messageId: 'found', data: { what, element, fix: text }, line });
const PADDING = 'delete it: the size step gives the padding';
const HEIGHT = 'delete it: `size` gives the height';
const ICON = 'use size="icon", "icon-xs" or "icon-bare"';
const SMALL = 'use size="xs", "sm" or "lg"';
const CARD = 'use p-card, p-tile or p-empty; the content gives a card its height';
const TALL = "use the shared control's variant `tall`";

ruleTester.run('ui-control-size has no baseline', uiControlSize, {
  valid: [{ name: 'the named sizes, a width, a margin and a class that reaches a child', ...fixtureCase('clean') }],
  invalid: [
    {
      name: 'reports every class with the replacement for it',
      ...fixtureCase('control-size'),
      errors: [
        fix(7, 'h-8', 'Button', SMALL),
        fix(8, 'min-h-control', 'Button', SMALL),
        fix(9, 'p-2', 'Button', PADDING),
        fix(10, 'px-2', 'Button', PADDING),
        fix(11, 'py-1', 'Button', PADDING),
        fix(12, '!pt-1', 'Button', PADDING),
        fix(13, 'sm:pb-[3px]', 'Button', PADDING),
        fix(14, 'h-6', 'Button', ICON),
        fix(15, 'h-auto', 'Button', 'use size="inline"'),
        fix(16, 'py-2', 'Button', 'use size="row"'),
        fix(17, 'h-7', 'CreateButton', SMALL),
        fix(18, 'pr-10', 'Input', 'use trailingAdornment'),
        fix(19, 'pl-8', 'SearchInput', 'use leadingAdornment'),
        fix(20, 'h-9', 'Input', HEIGHT),
        fix(21, 'min-h-[120px]', 'TextArea', 'use minLines="few" or "many"'),
        fix(22, 'style.minHeight', 'TextArea', 'use minLines="few" or "many"'),
        fix(23, 'h-control-sm', 'CustomSelect', HEIGHT),
        fix(24, 'h-9', 'ClientPicker', HEIGHT),
        fix(25, 'py-1', 'DateTimeField', PADDING),
        fix(26, 'p-4', 'Card', CARD),
        fix(27, 'p-0', 'Card', CARD),
        fix(28, 'p-0', 'CardContent', "use the shared control's variant `flush`"),
        fix(29, 'pb-head', 'CardHeader', PADDING),
        fix(30, 'h-[85vh]', 'Dialog', TALL),
        fix(31, 'p-6', 'DialogContent', PADDING),
        fix(32, 'style.paddingTop', 'Drawer', PADDING),
        fix(33, 'size-6', 'Button', ICON),
        fix(38, 'h-8', 'Button', 'use size="row"'),
      ],
    },
  ],
});

// What stands between the control and its class or style.
const inComponent = (before, jsx) => `function Sample({ compact, size, className }) { ${before}; return ${jsx}; }`;

ruleTester.run('ui-control-size and a size kept away from its control', uiControlSize, {
  valid: [
    ['a condition that compares', '', '<Button className={size === "p-4" ? "flex" : ""} />'],
    ['a class from the caller', '', '<Button className={className} />'],
    ['another entry of a lookup', 'const LOOK = { row: "flex", box: "p-4" }', '<Button className={LOOK.row} />'],
    ['a style without a size', 'const look = compact ? { width: 20 } : undefined', '<Button style={look} />'],
    ['a name that refers to itself', 'let look = "flex"; look = cn(look, "w-full")', '<Button className={look} />'],
    ['a card that may shrink', 'const FILL = compact ? "flex min-h-0 flex-1" : ""', '<Card className={FILL}><CardContent className={FILL} /></Card>'],
  ].map(([name, before, jsx]) => ({ name, code: inComponent(before, jsx) })),
  invalid: [
    ['a conditional constant', 'const look = compact ? "h-5" : undefined', '<Button className={look} />', ['h-5']],
    ['both sides of it', 'const look = compact ? "h-5 p-0" : "px-2"', '<Button className={look} />', ['h-5', 'p-0', 'px-2']],
    ['a constant of a constant', 'const S = "h-5"; const look = compact && S', '<Button className={cn("flex", look)} />', ['h-5']],
    ['a constant that two buttons share', 'const look = compact ? "h-5" : ""', '<p><Button className={look} /><Button className={look} /></p>', ['h-5']],
    ['a variable that is written later', 'let look = ""; if (compact) look = "h-5"', '<Button className={look} />', ['h-5']],
    ['a text that grows', 'let look = "flex"; look += " h-5"', '<Button className={look} />', ['h-5']],
    ['a lookup', 'const LOOK = { sm: "h-5", md: "h-7" }', '<Button className={LOOK[size]} />', ['h-5', 'h-7']],
    ['a named entry', 'const LOOK = { sm: "h-5", md: "flex" }', '<Button className={LOOK.sm} />', ['h-5']],
    ['a helper', 'const look = (small) => (small ? "h-5" : "")', '<Button className={look(compact)} />', ['h-5']],
    ['a declared helper', 'function look(small) { if (small) return "h-5"; return ""; }', '<Button className={look(compact)} />', ['h-5']],
    ['useMemo', 'const look = useMemo(() => (compact ? "h-5" : ""), [compact])', '<Button className={look} />', ['h-5']],
    ['a key of cn()', '', '<Button className={cn({ "h-5": compact })} />', ['h-5']],
    ['a joined list', 'const look = ["flex", compact && "h-5"].filter(Boolean).join(" ")', '<Button className={look} />', ['h-5']],
    ['the default of a prop', 'const Row = ({ look = "h-5" }) => <Button className={look} />', '<Row />', ['h-5']],
    ['props that are spread', 'const chip = { className: "px-2" }', '<Button {...chip} />', ['px-2']],
    ['a conditional style', '', '<Button style={compact ? { height: 20 } : undefined} />', ['style.height']],
    ['a style behind a condition', '', '<Button style={compact && { paddingTop: 2 }} />', ['style.paddingTop']],
    ['a style from a constant', 'const styles = { field: { padding: 5 } }', '<Input style={styles.field} />', ['style.padding']],
    ['a style that is spread', 'const base = { minHeight: 20 }', '<Input style={{ ...base, width: 20 }} />', ['style.minHeight']],
    ['a button that may shrink', '', '<Button className="min-h-0" />', ['min-h-0']],
  ].map(([name, before, jsx, found]) => ({
    name,
    code: inComponent(before, jsx),
    errors: found.map((what) => ({ message: new RegExp(`^\`${what}\` on <`) })),
  })),
});

const route = (name) => {
  const filename = path.join(FIXTURES, `server/src/app/msp/${name}/page.tsx`);
  return { code: fs.readFileSync(filename, 'utf8'), filename };
};

ruleTester.run('ui-route-page-edge has no baseline', uiRoutePageEdge, {
  valid: [
    { name: 'named page steps, zero and what stands inside the page', ...route('clean') },
    { name: 'a page that another file draws', code: 'export { default } from "./Page";' },
    { name: 'a page without a class', code: 'export default () => <Tickets />;' },
  ],
  invalid: [
    {
      name: 'reports the outermost box of every return',
      ...route('own-edge'),
      errors: [['container', 5], ['pt-[10px]', 6], ['sm:px-6', 6], ['p-6', 11]].map(([className, line]) => ({
        messageId: 'found',
        data: { className },
        line,
      })),
    },
    {
      name: 'an arrow function kept in a constant',
      code: 'const Page = () => <div className={cn("flex", "p-4")} />;\nexport default Page;',
      errors: [{ messageId: 'found', data: { className: 'p-4' }, line: 1 }],
    },
    ...[
      ['a class kept in a constant', 'const EDGE = "p-4";', '<div className={EDGE} />'],
      ['a conditional constant', 'const EDGE = wide ? "p-4" : "";', '<div className={`flex ${EDGE}`} />'],
      ['an entry of a lookup', 'const LOOK = { page: "p-4" };', '<div className={LOOK.page} />'],
      ['props that are spread', 'const box = { className: "p-4" };', '<div {...box} />'],
      ['a page kept in a constant', 'const body = <div className="p-4" />;', 'body'],
    ].map(([name, before, returned]) => ({
      name,
      code: `${before}\nexport default function Page() { return ${returned}; }`,
      errors: [{ messageId: 'found', data: { className: 'p-4' }, line: 1 }],
    })),
  ],
});

it('ui-route-page-edge looks at route files only', async () => {
  const eslint = new ESLint({ cwd: path.join(FIXTURES, '../../..') });
  const judged = async (file) => Boolean((await eslint.calculateConfigForFile(file)).rules['custom-rules/ui-route-page-edge']);
  for (const file of ['server/src/app/msp/test/ui-kit/page.tsx', 'server/src/app/layout.tsx', 'ee/server/src/app/msp/chat/page.tsx']) {
    assert.equal(await judged(file), true, file);
  }
  for (const file of ['server/src/app/msp/test/ui-kit/FormSample.tsx', 'server/src/components/page.tsx', 'packages/tickets/src/page.tsx']) {
    assert.equal(await judged(file), false, file);
  }
});

it('the named size rules leave the mobile app and the SDK samples alone', async () => {
  const eslint = new ESLint({ cwd: path.join(FIXTURES, '../../..') });
  const judged = async (file) => Boolean((await eslint.calculateConfigForFile(file)).rules['custom-rules/ui-control-size']);
  for (const file of ['packages/ui/src/components/Input.tsx', 'packages/tickets/src/Page.tsx', 'ee/server/src/components/A.tsx']) {
    assert.equal(await judged(file), true, file);
  }
  for (const file of ['ee/mobile/src/screens/A.tsx', 'sdk/samples/a/main.tsx']) assert.equal(await judged(file), false, file);
});

ruleTester.run('ui-raw-number-field has no baseline', uiRawNumberField, {
  valid: [{ name: 'shared controls and look-alikes', ...fixtureCase('clean') }],
  invalid: [
    {
      name: 'reports every occurrence',
      ...fixtureCase('number-field'),
      errors: [
        5, 9, 9, 10, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21,
      ].map((line) => ({ messageId: 'found', line })),
    },
  ],
});

ruleTester.run('ui-native-date has no baseline', uiNativeDate, {
  valid: [{ name: 'shared controls and look-alikes', ...fixtureCase('clean') }],
  invalid: [
    {
      name: 'reports every occurrence',
      ...fixtureCase('native-date'),
      errors: [7, 8, 9, 10, 11, 12].map((line) => ({ messageId: 'found', line })),
    },
  ],
});

ruleTester.run('ui-raw-choice has no baseline', uiRawChoice, {
  valid: [{ name: 'shared controls and look-alikes', ...fixtureCase('clean') }],
  invalid: [
    {
      name: 'reports every occurrence',
      ...fixtureCase('raw-choice'),
      errors: [5, 6, 7, 8, 9, 10, 11, 12, 13].map((line) => ({ messageId: 'found', line })),
    },
  ],
});

ruleTester.run('ui-padding-name has no baseline', uiPaddingName, {
  valid: [{ name: 'shared controls and look-alikes', ...fixtureCase('clean') }],
  invalid: [
    {
      name: 'reports every occurrence',
      ...fixtureCase('padding-name'),
      errors: ['pt-card', 'gap-tile', 'sm:py-card-header', '-mx-card', '!space-y-card', 'pb-tile'].map((className, i) => ({
        messageId: 'found',
        data: { className },
        line: i + 3,
      })),
    },
  ],
});

it('ui-padding-name knows every whole-box name', () => {
  const sizes = fs.readFileSync(path.join(FIXTURES, '../../../packages/ui/src/lib/uiSizes.ts'), 'utf8');
  const body = sizes.match(/UI_PADDINGS = \{([^}]*)\}/)[1];
  assert.deepEqual([...body.matchAll(/^\s*'?([\w-]+)'?:/gm)].map(([, name]) => name), PADDING_NAMES);
});

for (const [name, rule, lines] of [
  ['ui-table-column-kind', uiTableColumnKind, [4, 13, 14]],
  ['ui-table-column-percent', uiTableColumnPercent, [5, 6, 7, 8, 14]],
]) {
  ruleTester.run(`${name} has no baseline`, rule, {
    valid: [{ name: 'declared kinds and look-alikes', ...fixtureCase('clean') }],
    invalid: [{
      name: 'reports every occurrence',
      ...fixtureCase('table-column'),
      errors: lines.map((line) => ({ messageId: 'found', line })),
    }],
  });
}

ruleTester.run('ui-list-spacing outside list pages', uiListSpacing, {
  valid: [
    {
      name: 'a page without the list page frame is not counted',
      code: 'const card = <div className="p-6 gap-4" />;',
      filename: path.join(FIXTURES, 'dashboard.fixture.tsx'),
    },
  ],
  invalid: [],
});

ruleTester.run('ui-list-view-control in the shared control', uiListViewControl, {
  valid: [{ name: 'density in the list-views package', code: '<ViewDensityControl />;', filename: '/repo/packages/list-views/src/components/ListViewMenuLook.tsx', options }],
  invalid: [],
});

ruleTester.run('ui-record-spacing scope', uiRecordSpacing, {
  valid: [
    { name: 'a page without the pieces of a record page', code: 'const card = <div className="p-6 gap-4"><BentoTile id="a" /></div>;' },
    ...['Dialog', 'DialogContent', 'Drawer', 'Alert'].map((name) => ({
      name: `inside <${name}> on a record page`,
      code: `const a = <RecordPage><${name} className="p-6"><p className="mt-1" /></${name}></RecordPage>;`,
    })),
  ],
  invalid: ['RecordPage', 'RecordHeading', 'BentoBoard'].map((name) => ({
    name: `a page that renders <${name}>`,
    code: `const a = <div className="p-6"><${name} /></div>;`,
    errors: [{ messageId: 'found' }],
  })),
});

// Every raw class is judged by one rule, never by two and never by none.
for (const [name, jsx, judge] of [
  ['a plain screen', '<div className="p-6" />', uiPageSpacing],
  ['a dialog', '<Dialog><div className="p-6" /></Dialog>', uiOverlaySpacing],
  ['a drawer on a record page', '<RecordPage><Drawer><div className="p-6" /></Drawer></RecordPage>', uiOverlaySpacing],
  ['a dialog in a settings group', '<SettingsSection><Dialog><div className="p-6" /></Dialog></SettingsSection>', uiOverlaySpacing],
  ['a dialog on a list page', '<ListPage><Dialog><div className="p-6" /></Dialog></ListPage>', uiListSpacing],
  ['a list page', '<ListPage><div className="p-6" /></ListPage>', uiListSpacing],
  ['a record page', '<RecordPage><div className="p-6" /></RecordPage>', uiRecordSpacing],
  ['a message on a record page', '<RecordPage><Alert className="mb-4" /></RecordPage>', uiPageSpacing],
  ['a settings group', '<SettingsSection><div className="p-6" /></SettingsSection>', uiSettingsSpacing],
  ['a message in a settings group', '<SettingsSection><Alert className="mb-4" /></SettingsSection>', uiPageSpacing],
]) {
  for (const rule of [uiListSpacing, uiOverlaySpacing, uiPageSpacing, uiRecordSpacing, uiSettingsSpacing]) {
    const hasCeiling = 'overCeiling' in rule.meta.messages;
    const test = { name, code: `const a = ${jsx};`, ...(hasCeiling && { options }) };
    const error = hasCeiling ? { messageId: 'overCeiling', data: { count: 1, ceiling: 0 } } : { messageId: 'found' };
    ruleTester.run(`${rule.meta.docs.description}: ${name}`, rule, {
      valid: rule === judge ? [] : [test],
      invalid: rule === judge ? [{ ...test, errors: [error] }] : [],
    });
  }
}

ruleTester.run('ui-page-spacing on the UI kit test page', uiPageSpacing, {
  valid: [{ name: 'raw sizes shown on purpose', code: 'const a = <div className="p-6" />;', filename: '/repo/server/src/app/msp/test/ui-kit/page.tsx', options }],
  invalid: [],
});

ruleTester.run('ui-settings-spacing scope', uiSettingsSpacing, {
  valid: [
    ['outside a group', '<div className="p-6"><SettingsSections className="gap-4" /></div>'],
    ...['Dialog', 'DialogContent', 'Drawer', 'Alert'].map((name) => [
      `inside <${name}> in a group`,
      `<SettingsSection><${name} className="p-6"><p className="mt-1" /></${name}></SettingsSection>`,
    ]),
    ['named steps and zero in a group', '<SettingsSection><p className="mt-help space-y-field m-0 pt-[0px]" /></SettingsSection>'],
  ].map(([name, jsx]) => ({ name, code: `const a = ${jsx};` })),
  invalid: [],
});

ruleTester.run('ui-list-filter outside list screens', uiListFilter, {
  valid: [{ name: 'a search field in a file without a DataTable', code: '<SearchInput />;', options }],
  invalid: [],
});

const emptyList = (onClick, setup = 'const list = useListController({ id: "a", filters: [] });') =>
  `function List() { ${setup} return <DataTable emptyState={<Button id="a-clear-filters" onClick={${onClick}}>Clear filters</Button>} />; }`;

ruleTester.run('ui-list-filter and the clear button of an empty list', uiListFilter, {
  valid: [
    ['the reset of a list controller', 'list.reset'],
    ['the reset of a list controller in a function', '() => list.reset()'],
    ['emptying the search of a list controller', "() => list.search?.setDraft('')"],
  ].map(([name, onClick]) => ({ name, code: emptyList(onClick), options })),
  invalid: [
    ['the reset of a form', 'form.reset', 'const form = useForm(); const list = useListController({ id: "a", filters: [] });'],
    ['a reset without an object', 'reset', 'const { reset } = useListController({ id: "a", filters: [] });'],
    ['the reset of a prop', 'props.list.reset'],
    ['a controller of the same name in another function', '() => list.reset()', 'const list = useForm(); const Other = () => { const list = useListController({}); return list; };'],
    ['more than the reset', '() => { list.reset(); setOpen(false); }'],
    ['another call on the controller', "() => list.setFilter('status', 'all')"],
    ['putting a text into the search', "() => list.search?.setDraft('open')"],
  ].map(([name, onClick, setup]) => ({
    name,
    code: emptyList(onClick, setup),
    options,
    errors: [{ messageId: 'overCeiling', data: { count: 1, ceiling: 0 } }],
  })),
});

const settingsFile = path.join(FIXTURES, 'components/settings/other.fixture.tsx');
const otherFile = path.join(FIXTURES, 'dashboard.fixture.tsx');
const surplus = (count, line) => [{ messageId: 'overCeiling', data: { count, ceiling: 0 }, ...(line && { line }) }];

ruleTester.run('ui-settings-group scope, sub-headings and descriptions', uiSettingsGroup, {
  valid: [
    { name: 'a card title and a sub-heading on another page', code: 'const a = <Card><CardTitle>Open tickets</CardTitle><h4>Today</h4></Card>;', filename: otherFile },
    { name: 'a described group outside the settings folders', code: 'const a = <SettingsSection title="A" description="B" />;', filename: otherFile },
    { name: 'a description that a spread may carry', code: 'const a = <SettingsSection {...props} />;', filename: settingsFile },
    { name: 'the UI kit test page', code: 'const a = <SettingsSection title="A"><h4>B</h4></SettingsSection>;', filename: '/repo/server/src/app/msp/test/ui-kit/page.tsx' },
    { name: 'the SLA dashboard', code: 'const a = <CardTitle>Breaches</CardTitle>;', filename: '/repo/packages/sla/src/components/dashboard/SlaDashboard.tsx' },
    ...['Dialog', 'DialogContent', 'ConfirmationDialog', 'Drawer', 'Alert', 'AlertDescription'].map((name) => ({
      name: `headings inside <${name}>`,
      code: `const a = <${name}><div><CardHeader><CardTitle>A</CardTitle></CardHeader><h2>A</h2><h3>A</h3><h4>A</h4></div></${name}>;`,
      filename: settingsFile,
    })),
  ].map((test) => ({ ...test, options })),
  invalid: [
    ...['h4', 'h5', 'h6'].map((tag) => ({
      name: `<${tag}> in a settings folder`,
      code: `const a = <${tag}>A</${tag}>;`,
      filename: settingsFile,
      errors: surplus(1),
    })),
    { name: 'what stands before the first SettingsSection', code: 'const a = <CardTitle>A</CardTitle>;\nconst b = <SettingsSection title="B" description="C" />;', filename: otherFile, errors: surplus(1, 1) },
    { name: 'a file that only imports a layout component', code: 'import { SettingsRow } from "@alga-psa/ui/components/SettingsSection";\nconst a = <h4>A</h4>;', filename: otherFile, errors: surplus(1, 2) },
    { name: 'a form that a settings screen draws from another file', code: 'const a = <h4>A</h4>;', filename: '/repo/packages/sla/src/components/SlaPolicyForm.tsx', errors: surplus(1) },
    ...['', 'description', 'description=""', 'description={""}', 'description={undefined}', 'description={null}'].map((attribute) => ({
      name: `a group with ${attribute || 'no description'}`,
      code: `const a = <SettingsSection title="A" ${attribute} />;`,
      filename: settingsFile,
      errors: surplus(1),
    })),
    { name: 'a group without a description inside a dialog', code: 'const a = <Dialog><SettingsSection title="A" /></Dialog>;', filename: settingsFile, errors: surplus(1) },
    { name: 'a sub-heading inside a provider named after a drawer', code: 'const a = <DrawerProvider><h4>A</h4></DrawerProvider>;', filename: settingsFile, errors: surplus(1) },
  ].map((test) => ({ ...test, options })),
});

const cases = (rule, name, { counted = {}, notCounted = {} }) =>
  ruleTester.run(name, rule, {
    valid: Object.entries(notCounted).map(([title, code]) => ({ name: title, code, options })),
    invalid: Object.entries(counted).map(([title, code]) => ({ name: title, code, options, errors: surplus(1) })),
  });

cases(uiErrorText, 'ui-error-text and what speaks of an error', {
  counted: {
    'a guard outside a .map callback': 'const a = errors && rows.map((row) => <li className="text-red-600">{row.text}</li>);',
    'a guard in an if': 'function A() { if (loadError) { return <p className="text-destructive">{t("tryAgain")}</p>; } }',
    'the second half of a condition': 'const a = isInvalid ? null : <p className="text-red-600">{text}</p>;',
  },
  notCounted: {
    'red text about something else': 'const a = isOverdue && <span className="text-red-600">{days}</span>;',
    'a guard of the component around it': 'const a = error && <Panel><p className="text-red-600">{days}</p></Panel>;',
    'the word in a class name only': 'const a = <p className="text-red-600"><i className="error-icon" /></p>;',
    'a foreground token': 'const a = <p className="bg-destructive text-destructive-foreground">{error}</p>;',
    'a comment': 'const a = <p className="text-red-600">{/* not an error */}{days}</p>;',
    'the shared alert': 'const a = error && <Alert variant="destructive">{error}</Alert>;',
  },
});

cases(uiDialogFooter, 'ui-dialog-footer and where the footer comes from', {
  counted: {
    'a variable of the same file': 'function A() { const footer = <Button>Save</Button>; return <Dialog footer={footer} />; }',
    'buttons in the body of a form': 'const a = <Dialog><form><div className={cn("flex", "justify-end")}><Button>{t("actions.cancel")}</Button></div></form></Dialog>;',
  },
  notCounted: {
    'a variable that holds FormActions': 'function A() { const footer = <FormActions id="a" mode="edit" />; return <Dialog footer={footer} />; }',
    'FormActions inside DialogFooter': 'const a = <Dialog><DialogFooter><FormActions id="a" mode="edit" /></DialogFooter></Dialog>;',
    'a footer from a prop': 'function A({ footer }) { return <Dialog footer={footer} />; }',
    'a footer from a call': 'const a = <Dialog footer={renderFooter()} />;',
    'the shared confirmation dialog': 'const a = <ConfirmationDialog footer={<p>Note</p>} />;',
    'the footer of a drawer': 'const a = <Drawer footer={<Button>Close</Button>} />;',
    'a row without Cancel or Close': 'const a = <Dialog><div className="flex justify-between"><Button>Add line</Button></div></Dialog>;',
  },
});

cases(uiDialogHeading, 'ui-dialog-heading and what is an overlay', {
  counted: {
    'a dialog of another name': 'const a = <ShareDialog><h3>A</h3></ShareDialog>;',
    'a heading in a prop of a dialog': 'const a = <Dialog title={<h2>A</h2>} />;',
  },
  notCounted: {
    'a heading outside an overlay': 'const a = <section><h3>A</h3></section>;',
    'a provider named after a drawer': 'const a = <DrawerProvider><h3>A</h3></DrawerProvider>;',
    'the shared alert title': 'const a = <Alert><AlertTitle>A</AlertTitle></Alert>;',
  },
});

it('the failure message links to the guideline section of the rule', () => {
  const link = ({ meta: { messages } }) => (messages.overCeiling ?? messages.found).match(/design_guidelines\.md#[\w-]+/)[0];
  assert.equal(link(uiRawButton), 'design_guidelines.md#page-chrome');
  assert.equal(link(uiRawNumberField), 'design_guidelines.md#number-fields');
  assert.equal(link(uiNativeDate), 'design_guidelines.md#date-and-time-fields');
  assert.equal(link(uiRawChoice), 'design_guidelines.md#tick-boxes-radios-and-switches');
  assert.equal(link(uiTypeface), 'design_guidelines.md#typeface');
  assert.equal(link(uiPaddingName), 'design_guidelines.md#spacing-rules');
  assert.equal(link(uiListViewControl), 'design_guidelines.md#list-view-control');
  for (const rule of [uiControlSize, uiListSpacing, uiRecordSpacing, uiSettingsSpacing]) {
    assert.equal(link(rule), 'design_guidelines.md#sizes-and-spacing');
  }
  assert.equal(link(uiRoutePageEdge), 'design_guidelines.md#building-a-new-page');
  for (const rule of [uiTableColumnFixedWidth, uiTableColumnKind, uiTableColumnPercent]) {
    assert.equal(link(rule), 'design_guidelines.md#tables-column-widths');
  }
  assert.equal(link(uiViewSwitcherClass), 'design_guidelines.md#view-switcher');
  for (const rule of [uiDialogFooter, uiDialogHeading, uiEditorLook, uiErrorText, uiRawLabel, uiRequiredMark]) {
    assert.equal(link(rule), 'design_guidelines.md#dialogs-and-forms');
  }
});

it('a spacing rule offers no way to raise a ceiling', () => {
  for (const rule of [uiOverlaySpacing, uiPageSpacing]) assert.doesNotMatch(rule.meta.messages.overCeiling, /allow-raise/);
  assert.match(uiRawButton.meta.messages.overCeiling, /allow-raise/);
});
