import { tenantDb } from '@alga-psa/db';
import { apiRecordsContent } from '@alga-psa/shared/lib/recordsExport/apiRecords';
import { recordsExportBatches, type RecordsExportDefinition } from '@alga-psa/shared/lib/recordsExport/definition';
import { invoiceApiLinks, invoiceApiQuery, withRecurringSummary } from '../invoiceApiRows';

/** `GET /api/v1/invoices/export`: every invoice as `GET /api/v1/invoices` lists it, newest first. */
export const invoiceApiExport: RecordsExportDefinition = {
  source: 'api.invoices',
  origin: 'api',
  resource: 'invoice',
  formats: ['csv', 'json'],
  parseParams: () => ({}),
  fileName: () => 'invoices',
  async open({ trx, tenant, format }) {
    const ids: string[] = await tenantDb(trx, tenant).table('invoices').orderBy('created_at', 'desc').orderBy('invoice_id').pluck('invoice_id');
    return apiRecordsContent(format, recordsExportBatches(ids, async (batch) => {
      const invoices: Array<Record<string, any>> = await invoiceApiQuery(trx, tenant)
        .whereIn('invoices.invoice_id', batch)
        .orderBy('invoices.created_at', 'desc').orderBy('invoices.invoice_id');
      return (await withRecurringSummary(trx, tenant, invoices)).map((invoice) => ({ ...invoice, _links: invoiceApiLinks(invoice) }));
    }));
  },
};
