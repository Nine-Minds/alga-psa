import { conversionDiagnosticCopy } from '@alga-psa/migration-spec';
import { recordTypeLabel } from './migrationUi';

/** Connector messages remain readable in CLI output. The browser uses codes and
 * structured context, never translated prose parsed back out of an English message. */
export interface ConversionDiagnostic {
  code: string;
  message: string;
  sourceRow?: number;
  params?: Record<string, string | number>;
}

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
  const copy = conversionDiagnosticCopy(diagnostic.code, diagnostic.params);
  if (!copy) return diagnostic.message;
  const row = diagnostic.sourceRow == null ? '' : t('importExport.migration.conversion.row', { row: diagnostic.sourceRow });
  const prefix = [diagnostic.params?.feed, row].filter(Boolean).join(' · ');
  const params = diagnostic.code === 'CSV_FILE_FORMAT' ? fileFormat(copy.params, t) : copy.params;
  const message = t(copy.key, params);
  return prefix ? `${prefix}: ${message}` : message;
}
