import { globalSlot } from '@alga-psa/core/globalSlot';
import type { RecordsExportDefinition } from '@alga-psa/shared/lib/recordsExport/definition';
import { RECORDS_EXPORT_TYPES } from './recordTypes';

/**
 * The exports the job can run. The engine looks them up here and knows none by name. Shared by the process, because
 * an export that only the host knows is registered at boot and looked up from a server action.
 */
const registry = globalSlot('alga.jobs.recordsExportTypes', () => new Map<string, RecordsExportDefinition>());

/** Idempotent; the last registration of a source wins. */
export function registerRecordsExportType(definition: RecordsExportDefinition): void {
  registry().set(definition.source, definition);
}

export function recordsExportDefinition(source: string): RecordsExportDefinition | undefined {
  return registry().get(source);
}

for (const definition of RECORDS_EXPORT_TYPES) registerRecordsExportType(definition);
