import type { RecordsExportDefinition } from '@alga-psa/shared/lib/recordsExport/definition';
import { RECORDS_EXPORT_TYPES } from './recordTypes';

/** The exports the job can run. The engine looks them up here and knows none by name. */
const registry = new Map<string, RecordsExportDefinition>();

export function registerRecordsExportType(definition: RecordsExportDefinition): void {
  const known = registry.get(definition.source);
  if (known && known !== definition) throw new Error(`Records export ${definition.source} is already registered`);
  registry.set(definition.source, definition);
}

export function recordsExportDefinition(source: string): RecordsExportDefinition | undefined {
  return registry.get(source);
}

for (const definition of RECORDS_EXPORT_TYPES) registerRecordsExportType(definition);
