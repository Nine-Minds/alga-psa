import { recordTypeLabel } from './migrationUi';

/** Connector messages remain readable in CLI output. The browser uses codes and
 * structured context, never translated prose parsed back out of an English message. */
export interface ConversionDiagnostic {
  code: string;
  message: string;
  sourceRow?: number;
  params?: Record<string, string | number>;
}

const keys: Record<string, string> = {
  EXCLUDED_REFERENCE_CLEARED: 'excludedReference',
  ATTACHMENT_UNREADABLE: 'attachmentUnavailable',
  CW_INVALID_TIMESTAMP: 'invalidValue', CW_INVALID_DATE: 'invalidValue',
  MSPM_INVALID_TIMESTAMP: 'invalidValue', MSPM_INVALID_DATE: 'invalidValue',
  MSPM_EMPTY_RICH_TEXT: 'emptyRichText', MSPM_RICH_TEXT_FLATTENED: 'richText',
  HALO_REFERENCE_MISSING: 'referenceMissing', HALO_INVALID_DATE: 'invalidValue',
  HALO_INACTIVE_AS_ACTIVE: 'inactiveAsActive',
  HALO_VISIBILITY_UNKNOWN: 'visibilityUnknown', HALO_RICH_TEXT_FLATTENED: 'richText',
  CSV_EMPTY_ROW: 'emptyRow', CSV_MISSING_REQUIRED: 'missingRequired',
  CSV_DUPLICATE_RECORD: 'duplicate', CSV_UNMAPPED_COLUMN: 'unmapped',
  CSV_UNRESOLVED_REFERENCE: 'unresolved', CSV_ROW_NUMBER_IDS: 'rowIds',
  CSV_REFERENCE_CLEARED: 'referenceCleared', CSV_REFERENCED_ROW_SKIPPED: 'referencedRowSkipped',
  CSV_TEXT_TRUNCATED: 'textTruncated',
  CSV_INVALID_NAME: 'invalidValue', CSV_INVALID_TIMESTAMP: 'invalidValue',
  CSV_INVALID_DATE: 'invalidValue', CSV_INVALID_FLAG: 'invalidValue',
  CSV_INVALID_CURRENCY: 'invalidValue', CSV_INVALID_NUMBER: 'invalidValue',
  CSV_INVALID_MONEY: 'invalidValue', CSV_MONEY_DROPPED: 'invalidValue',
  CSV_INVALID_BILLING_FREQUENCY: 'unsupportedBillingFrequency',
  CSV_AMBIGUOUS_VALUE: 'ambiguousValue', CSV_FILE_FORMAT: 'fileFormat',
  CSV_ENCODING_ASSUMED: 'encodingAssumed',
  CSV_MISSING_CURRENCY: 'invalidValue', CSV_CUSTOM_FIELD_TOO_LARGE: 'tooLarge',
  CSV_EXTENSION_TOO_LARGE: 'tooLarge',
};

const encodings: Record<string, string> = {
  'utf-8': 'UTF-8', 'windows-1252': 'Windows-1252', 'utf-16le': 'UTF-16', 'utf-16be': 'UTF-16',
};
/** `decimalMark` arrives as a word and a tab cannot be seen, so both are shown as something to read. */
function fileFormat(
  params: Record<string, string | number>,
  t: (key: string, options?: any) => string,
): Record<string, string | number> {
  return {
    ...params,
    encoding: encodings[params.encoding] ?? params.encoding,
    delimiter: params.delimiter === '\t' ? t('importExport.migration.conversion.tab') : params.delimiter,
    decimalMark: params.decimalMark === 'comma' ? ',' : '.',
  };
}

export function exclusionMessage(
  type: string,
  atSource: number | null,
  t: (key: string, options?: any) => string,
): string {
  const name = recordTypeLabel(type, t);
  return atSource == null
    ? t('importExport.migration.selection.excluded', { name })
    : t('importExport.migration.selection.excludedCount', { name, atSource });
}

export function translateConversionDiagnostic(
  diagnostic: ConversionDiagnostic,
  t: (key: string, options?: any) => string,
): string {
  if (diagnostic.code === 'RECORD_TYPE_EXCLUDED') {
    const count = diagnostic.params?.atSource;
    return exclusionMessage(String(diagnostic.params?.type), typeof count === 'number' ? count : null, t);
  }
  const context = diagnostic.code === 'CSV_FILE_FORMAT' ? fileFormat(diagnostic.params ?? {}, t) : diagnostic.params ?? {};
  // Jobs converted before the source cadence was recorded keep the generic text.
  const key = diagnostic.code === 'CSV_INVALID_BILLING_FREQUENCY' && !context.value
    ? 'invalidValue' : keys[diagnostic.code];
  if (!key) return diagnostic.message;
  const row = diagnostic.sourceRow == null ? '' : t('importExport.migration.conversion.row', { row: diagnostic.sourceRow });
  const prefix = [context.feed, row].filter(Boolean).join(' · ');
  const message = t(`importExport.migration.conversion.${key}`, context);
  return prefix ? `${prefix}: ${message}` : message;
}
