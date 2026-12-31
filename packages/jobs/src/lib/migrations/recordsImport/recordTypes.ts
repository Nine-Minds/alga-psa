import { clientRecordsImport } from '@alga-psa/clients/lib/recordsImport/clientRecordsImport';
import { contactRecordsImport } from '@alga-psa/clients/lib/recordsImport/contactRecordsImport';
import { openingBalanceRecordsImport } from '@alga-psa/inventory/lib/recordsImport/openingBalanceRecordsImport';
import { projectTaskRecordsImport } from '@alga-psa/projects/lib/recordsImport/projectTaskRecordsImport';
import type { RecordsImportDefinition } from '@alga-psa/shared/lib/recordsImport/definition';
import { ticketRecordsImport } from '@alga-psa/tickets/lib/recordsImport/ticketRecordsImport';

/** Every record type that ships. A new one is added to this list; see docs/architecture/records-imports.md. */
export const RECORDS_IMPORT_TYPES: readonly RecordsImportDefinition[] = [
  clientRecordsImport, contactRecordsImport, ticketRecordsImport, projectTaskRecordsImport, openingBalanceRecordsImport,
];
