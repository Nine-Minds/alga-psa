/** @vitest-environment jsdom */

import React from 'react';
import { render } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import deWorkflows from '../../../../../../../server/public/locales/de/msp/workflows.json';
import type { ExpressionContext } from '../ExpressionEditor';

const editor = vi.hoisted(() => ({ context: undefined as ExpressionContext | undefined }));

vi.mock('@alga-psa/ui/lib/i18n/client', () => {
  const read = (key: string) =>
    key.split('.').reduce<unknown>((node, part) => (node as Record<string, unknown> | undefined)?.[part], deWorkflows);
  const t = (key: string) => String(read(key) ?? key);
  return { useTranslation: () => ({ t }) };
});
vi.mock('../ExpressionEditor', () => ({
  ExpressionEditor: ({ context }: { context: ExpressionContext }) => {
    editor.context = context;
    return null;
  },
}));
vi.mock('../../mapping/WorkflowFieldPicker', () => ({ WorkflowInsertFieldPicker: () => null }));

import { ExpressionEditorField } from '../ExpressionEditorField';

const descriptionsOf = (schema: ExpressionContext['errorSchema']) =>
  Object.fromEntries(Object.entries(schema?.properties ?? {}).map(([name, field]) => [name, field.description]));

describe('ExpressionEditorField context', () => {
  it('describes meta and error fields in the language of the user', () => {
    render(
      <ExpressionEditorField idPrefix="expr" value="" onChange={vi.fn()} fieldOptions={[]} dataContext={{ inCatchBlock: true }} />
    );

    const { metaFields, errorFields } = deWorkflows.expressionEditor;
    expect(descriptionsOf(editor.context?.metaSchema)).toEqual(metaFields);
    expect(descriptionsOf(editor.context?.errorSchema)).toEqual(errorFields);
    expect(errorFields.message).toBe('Was schiefgelaufen ist');
  });

  it('offers no error fields outside a catch block', () => {
    render(<ExpressionEditorField idPrefix="expr" value="" onChange={vi.fn()} fieldOptions={[]} dataContext={{}} />);

    expect(editor.context?.errorSchema).toBeUndefined();
  });
});
