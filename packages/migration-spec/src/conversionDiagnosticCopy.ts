// These are the placeholders in importExport.migration.conversion across locales.
const displayedParams = {
  invalidValue: ['column'],
  unsupportedBillingFrequency: ['value'],
  emptyRichText: [],
  richText: [],
  attachmentUnavailable: ['ticket', 'name', 'size'],
  emptyRow: [],
  missingRequired: ['columns'],
  duplicate: [],
  unmapped: ['column'],
  unresolved: ['column'],
  referenceCleared: ['column'],
  referenceMissing: ['column', 'value'],
  inactiveAsActive: ['count'],
  visibilityUnknown: [],
  referencedRowSkipped: ['column'],
  textTruncated: ['column'],
  rowIds: ['count'],
  tooLarge: [],
  excludedReference: ['column', 'count'],
  ambiguousValue: ['column'],
  encodingAssumed: ['encoding'],
  fileFormat: ['encoding', 'delimiter', 'decimalMark'],
} as const;

const keys: Readonly<Record<string, keyof typeof displayedParams>> = {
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

/** Shared by the worker's warning selection and the job detail's translation. */
export function conversionDiagnosticCopy(code: string, context: Record<string, string | number> = {}) {
  // Jobs converted before the source cadence was recorded keep the generic text.
  const key = code === 'CSV_INVALID_BILLING_FREQUENCY' && !context.value
    ? 'invalidValue' : Object.hasOwn(keys, code) ? keys[code] : undefined;
  if (!key) return undefined;
  const params: Record<string, string | number> = {};
  for (const field of displayedParams[key]) {
    if (context[field] !== undefined) params[field] = context[field];
  }
  return { key: `importExport.migration.conversion.${key}`, params };
}
