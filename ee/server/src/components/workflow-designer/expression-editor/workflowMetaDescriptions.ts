import type { TFunction } from 'i18next';

/** What the expression editor says about each field under `meta`. */
export const getWorkflowMetaDescriptions = (t: TFunction): Record<'state' | 'traceId' | 'tags', string> => ({
  state: t('expressionEditor.metaFields.state', { defaultValue: 'Workflow state' }),
  traceId: t('expressionEditor.metaFields.traceId', { defaultValue: 'Trace ID' }),
  tags: t('expressionEditor.metaFields.tags', { defaultValue: 'Workflow tags' }),
});
