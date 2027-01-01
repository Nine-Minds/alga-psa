import { clientListExport } from '@alga-psa/clients/lib/recordsExport/clientListExport';
import { contactListExport } from '@alga-psa/clients/lib/recordsExport/contactListExport';
import { projectTaskExport } from '@alga-psa/projects/lib/recordsExport/projectTaskExport';
import type { RecordsExportDefinition } from '@alga-psa/shared/lib/recordsExport/definition';
import { ticketListExport } from '@alga-psa/tickets/lib/recordsExport/ticketListExport';

/** Every records export that ships. A new one is added to this list; see docs/architecture/records-exports.md. */
export const RECORDS_EXPORT_TYPES: readonly RecordsExportDefinition[] = [
  clientListExport, contactListExport, projectTaskExport, ticketListExport,
];
