import { readFileSync } from 'node:fs';
import path from 'node:path';
import type { TFunction } from 'i18next';
import type * as monaco from 'monaco-editor';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createCompletionProvider, type ExpressionContext } from '../completionProvider';
import { validateExpression } from '../diagnosticsProvider';
import { builtinFunctions, describeFunction } from '../functionDefinitions';
import { createHoverProvider } from '../hoverProvider';
import { createSignatureHelpProvider } from '../signatureHelpProvider';
import { englishText, setExpressionEditorTranslator } from '../workflowMetaDescriptions';

// The editor builds its function keys at run time from the function tables, so the missing-key check
// cannot see them. This asks the providers for every text they can show, the way Monaco does.

const LOCALES_DIR = path.resolve(__dirname, '../../../../../../../server/public/locales');
const LOCALES = ['af', 'de', 'en', 'es', 'fr', 'it', 'nl', 'pl', 'pt', 'sv', 'xx', 'yy'];

const readKey = (locale: string) => {
  const messages = JSON.parse(readFileSync(path.join(LOCALES_DIR, locale, 'msp/workflows.json'), 'utf8'));
  return (key: string): unknown => key.split('.').reduce<any>((value, segment) => value?.[segment], messages);
};

const monacoStub = {
  languages: {
    CompletionItemKind: { Variable: 0, Function: 1, Keyword: 2, Operator: 3, Snippet: 4, Property: 5 },
    CompletionItemInsertTextRule: { InsertAsSnippet: 4 },
  },
} as unknown as typeof monaco;

const modelOf = (text: string) =>
  ({
    getValue: () => text,
    getValueInRange: () => text,
    getLineContent: () => text,
    getOffsetAt: () => text.length,
    getWordUntilPosition: () => ({ word: '', startColumn: text.length + 1, endColumn: text.length + 1 }),
  }) as unknown as monaco.editor.ITextModel;
const atEndOf = (text: string) => ({ lineNumber: 1, column: text.length + 1 }) as monaco.Position;

const everything: ExpressionContext = {
  eventSchema: { type: 'object' },
  payloadSchema: {
    type: ['object', 'null'],
    properties: { list: { type: 'array', items: { type: 'string' } }, state: { enum: ['a', 'b'] } },
  },
  forEachItemVar: 'item',
  forEachIndexVar: 'index',
  inCatchBlock: true,
};

const suggestions = (text: string): monaco.languages.CompletionItem[] =>
  (createCompletionProvider(monacoStub, () => everything).provideCompletionItems(
    modelOf(text), atEndOf(text), {} as any, {} as any
  ) as monaco.languages.CompletionList).suggestions;

const hover = (word: string, context: ExpressionContext = everything): string | undefined =>
  ((createHoverProvider(monacoStub, () => context).provideHover(modelOf(word), atEndOf(word), {} as any) as
    | monaco.languages.Hover
    | null)?.contents[0] as { value: string } | undefined)?.value;

const signature = (text: string) =>
  (createSignatureHelpProvider(monacoStub).provideSignatureHelp(
    modelOf(text), atEndOf(text), {} as any, {} as any
  ) as monaco.languages.SignatureHelpResult).value.signatures[0];

/** Shows every text the providers have. */
function showEverything() {
  suggestions('');
  suggestions('$');
  for (const fn of builtinFunctions) hover(fn.name);
  for (const root of ['payload', 'event', 'vars', 'meta', 'error', 'item', 'index']) hover(root);
  hover('payload', { allowPayloadRoot: false });
  hover('error', {});
  hover('payload.list');
  hover('payload.state');
  for (const word of ['and', 'or', 'not', 'in', 'true', 'false', 'null']) hover(word, {});
  signature('$truncate(');
  validateExpression(')', {});
  validateExpression('(]', {});
  validateExpression('(', {});
  validateExpression('"open', {});
  validateExpression('$zzz()', {});
  validateExpression('$len2()', {});
  validateExpression('#', {});
  validateExpression('payloads.a', {});
  validateExpression('payload.missing', { payloadSchema: { type: 'object', properties: {} } });
}

const asked = new Map<string, string>();
const record = ((key: string, options: { defaultValue: string }) => {
  asked.set(key, options.defaultValue);
  return `«${key}»`;
}) as unknown as TFunction;

beforeEach(() => {
  asked.clear();
  setExpressionEditorTranslator(record);
  showEverything();
});
afterEach(() => setExpressionEditorTranslator(englishText));

describe('expression editor texts', () => {
  it.each(LOCALES)('%s has every text the providers show', (locale) => {
    const read = readKey(locale);
    const missing = [...asked.keys()].filter((key) => typeof read(key) !== 'string' || !read(key));
    expect(missing).toEqual([]);
  });

  it('keeps each English value equal to its default in the code', () => {
    const read = readKey('en');
    expect([...asked].filter(([key, text]) => read(key) !== text)).toEqual([]);
  });

  it('has a key for each description, and only for descriptions', () => {
    for (const fn of builtinFunctions) {
      const described = describeFunction(fn, record);
      expect({ ...described, description: '', parameters: [] }).toEqual({ ...fn, description: '', parameters: [] });
      expect(described.description).toMatch(/^«expressionEditor\./);
      expect(described.parameters.map((parameter) => parameter.name)).toEqual(fn.parameters.map((parameter) => parameter.name));
      for (const parameter of described.parameters) expect(parameter.description).toMatch(/^«expressionEditor\./);
    }
  });

  it('reads the current language each time a text is shown', () => {
    const item = suggestions('').find((suggestion) => suggestion.label === 'payload')!;
    expect(item).toMatchObject({ insertText: 'payload', detail: '«expressionEditor.completions.roots.payload.detail»' });
    expect(signature('$truncate(').label).toMatch(/^\$truncate\(/);

    setExpressionEditorTranslator(englishText);

    expect(suggestions('').find((suggestion) => suggestion.label === 'payload')!.detail).toBe('Workflow input data');
    expect(validateExpression(')', {})[0].message).toBe("Unexpected closing bracket ')'");
    expect(hover('and', {})).toBe(
      '**and**\n\nLogical AND operator.\n\n`a and b` returns `true` if both `a` and `b` are truthy.'
    );
    expect(hover('$truncate')).toContain('**Parameters:**');
  });
});
