import type { RecordsImportDefinition } from '@alga-psa/shared/lib/recordsImport/definition';
import type { RecordsImportProfile } from '@alga-psa/shared/lib/recordsImport/types';
import { RECORDS_IMPORT_TYPES } from './recordTypes';

/** Kinds of record a records import can hold. The engine looks them up here and knows none by name. */
const registry = new Map<string, RecordsImportDefinition>();

export function registerRecordsImportType(definition: RecordsImportDefinition): void {
  const known = registry.get(definition.recordType);
  if (known && known !== definition) throw new Error(`Record type ${definition.recordType} is already registered`);
  registry.set(definition.recordType, definition);
}

export function recordsImportDefinition(recordType: string): RecordsImportDefinition | undefined {
  return registry.get(recordType);
}

for (const definition of RECORDS_IMPORT_TYPES) registerRecordsImportType(definition);

/** The profile of a records-import job; null for every other migration job. */
export function parseRecordsImportProfile(job: { records_import?: unknown } | null | undefined): RecordsImportProfile | null {
  const raw = typeof job?.records_import === 'string' ? JSON.parse(job.records_import) : job?.records_import;
  if (!raw || typeof raw !== 'object') return null;
  const { recordType, existing, options } = raw as RecordsImportProfile;
  return { recordType: String(recordType), existing: existing === 'update' ? 'update' : 'skip', ...(options ? { options } : {}) };
}
