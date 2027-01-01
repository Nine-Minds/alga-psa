import { assetApiExport } from '@alga-psa/assets/lib/recordsExport/assetApiExport';
import { invoiceApiExport } from '@alga-psa/billing/lib/recordsExport/invoiceApiExport';
import { clientListExport } from '@alga-psa/clients/lib/recordsExport/clientListExport';
import { contactApiExport } from '@alga-psa/clients/lib/recordsExport/contactApiExport';
import { contactListExport } from '@alga-psa/clients/lib/recordsExport/contactListExport';
import { projectApiExport } from '@alga-psa/projects/lib/recordsExport/projectApiExport';
import { projectTaskExport } from '@alga-psa/projects/lib/recordsExport/projectTaskExport';
import { timeEntryApiExport } from '@alga-psa/scheduling/lib/recordsExport/timeEntryApiExport';
import { timeSheetApiExport } from '@alga-psa/scheduling/lib/recordsExport/timeSheetApiExport';
import type { RecordsExportDefinition } from '@alga-psa/shared/lib/recordsExport/definition';
import { ticketListExport } from '@alga-psa/tickets/lib/recordsExport/ticketListExport';

/** Every records export that ships. A new one is added to this list; see docs/architecture/records-exports.md. */
export const RECORDS_EXPORT_TYPES: readonly RecordsExportDefinition[] = [
  clientListExport, contactListExport, projectTaskExport, ticketListExport,
  assetApiExport, contactApiExport, invoiceApiExport, projectApiExport, timeEntryApiExport, timeSheetApiExport,
];
