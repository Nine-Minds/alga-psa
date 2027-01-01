import type { TFunction } from 'i18next';

/** What the user reads once the file is there: that it is ready, or that more rows match than it holds. */
export function workflowExportNotice(t: TFunction, result: { truncated?: boolean; rowCount?: number }, ready: string): string {
  return result.truncated
    ? t('actions.exportTruncated', { rows: result.rowCount, defaultValue: 'The file holds only the first {{rows}} rows.' })
    : ready;
}
