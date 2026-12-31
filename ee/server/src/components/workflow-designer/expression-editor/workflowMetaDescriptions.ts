import type { TFunction } from 'i18next';
import {
  WORKFLOW_CAUGHT_ERROR_FIELDS,
  WORKFLOW_CAUGHT_ERROR_SCHEMA,
  type WorkflowCaughtErrorField,
} from '@alga-psa/workflows/authoring';

/** Reads the English text of each key, for callers outside React. */
export const englishText = ((_key: string, options: { defaultValue: string } & Record<string, unknown>) =>
  options.defaultValue.replace(/\{\{(\w+)\}\}/g, (placeholder, name: string) =>
    name in options ? String(options[name]) : placeholder
  )) as unknown as TFunction;

// Monaco keeps one set of providers for all editors and calls them outside React, so they read the
// translator from here each time they build a text.
let expressionEditorTranslator: TFunction = englishText;

/** Called by the editor component whenever the reader's language changes. */
export const setExpressionEditorTranslator = (t: TFunction): void => {
  expressionEditorTranslator = t;
};

export const getExpressionEditorTranslator = (): TFunction => expressionEditorTranslator;

/** What the expression editor says about each field under `meta`. */
export const getWorkflowMetaDescriptions = (t: TFunction): Record<'state' | 'traceId' | 'tags', string> => ({
  state: t('expressionEditor.metaFields.state', { defaultValue: 'Workflow state' }),
  traceId: t('expressionEditor.metaFields.traceId', { defaultValue: 'Trace ID' }),
  tags: t('expressionEditor.metaFields.tags', { defaultValue: 'Workflow tags' }),
});

/** The fields of a caught error, with what each one holds in the reader's language. */
export const getWorkflowCaughtErrorFields = (t: TFunction): WorkflowCaughtErrorField[] => {
  const descriptions: Record<WorkflowCaughtErrorField['name'], string> = {
    message: t('expressionEditor.errorFields.message', { defaultValue: 'What went wrong' }),
    code: t('expressionEditor.errorFields.code', { defaultValue: 'Error code from the failing action, e.g. NOT_FOUND' }),
    category: t('expressionEditor.errorFields.category', { defaultValue: 'Kind of error, e.g. ActionError or ValidationError' }),
    nodePath: t('expressionEditor.errorFields.nodePath', { defaultValue: 'Which step failed' }),
    at: t('expressionEditor.errorFields.at', { defaultValue: 'When it failed (ISO 8601)' }),
    details: t('expressionEditor.errorFields.details', { defaultValue: 'Extra details from the failing action' }),
  };
  return WORKFLOW_CAUGHT_ERROR_FIELDS.map((field) => ({ ...field, description: descriptions[field.name] }));
};

export const getWorkflowCaughtErrorSchema = (t: TFunction) => ({
  ...WORKFLOW_CAUGHT_ERROR_SCHEMA,
  properties: Object.fromEntries(
    getWorkflowCaughtErrorFields(t).map((field) => [field.name, { type: field.type, description: field.description }])
  ),
});
