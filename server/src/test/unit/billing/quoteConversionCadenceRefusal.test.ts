import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createInstance } from 'i18next';
import fs from 'node:fs';
import path from 'node:path';

const state = vi.hoisted(() => ({ quote: {} as any, writes: vi.fn() }));
vi.mock('@alga-psa/db', () => ({
  tenantDb: (db: any) => ({ table: (table: string) => db(table) }),
  withTransaction: async (db: any, work: any) => work(db),
}));
vi.mock('../../../../../packages/billing/src/models/quote', () => ({ default: { getById: async () => state.quote } }));
vi.mock('../../../../../packages/billing/src/models/contract', () => ({ default: { create: (...args: any[]) => state.writes(...args) } }));
vi.mock('../../../../../packages/billing/src/models/quoteActivity', () => ({ default: {} }));
vi.mock('@shared/services/numberingService', () => ({ SharedNumberingService: {} }));

import { convertQuoteToDraftContract as serviceConvert } from '../../../../../packages/billing/src/services/quoteConversionService';
import { convertQuoteToDraftContract as workerConvert, Quote } from '../../../../../shared/workflow/runtime/actions/businessOperations/crmWorkerDal';
import { clientCadenceFrequencyActionError } from '../../../../../packages/billing/src/lib/billing/clientCadenceFrequencyActionError';
import { rethrowAsStandardError } from '../../../../../shared/workflow/runtime/actions/businessOperations/shared';
import { localizeWorkflowCadenceError } from '../../../../../ee/server/src/components/workflow-run-studio/workflowRunDisplayError';

const db = ((table: string) => {
  const query: any = {
    where: () => query, forUpdate: () => query,
    // Billing profiles: none sets a cycle of its own.
    select: async () => [],
    first: async () => table === 'clients' ? { billing_cycle: 'monthly' } : state.quote,
    insert: state.writes, update: state.writes, delete: state.writes,
  };
  return query;
}) as any;

const resources = Object.fromEntries(['msp/contract-lines', 'features/billing'].map(ns => [ns,
  JSON.parse(fs.readFileSync(path.resolve(__dirname, '../../../../public/locales/de', ns + '.json'), 'utf8')),
]));

describe('quote conversion cadence refusals reach callers before any write', () => {
  beforeEach(() => {
    state.writes.mockClear();
    vi.spyOn(Quote, 'getById').mockImplementation(async () => state.quote);
  });
  it.each([
    ['service', serviceConvert], ['workflow', workerConvert],
  ] as const)('%s refuses weekly and bi-weekly items atomically with localized caller detail', async (name, convert) => {
    const i18n = createInstance();
    await i18n.init({ lng: 'de', resources: { de: resources }, interpolation: { escapeValue: false } });
    for (const frequency of ['weekly', 'bi-weekly']) {
      state.quote = { quote_id: 'quote-1', tenant: 'tenant-1', client_id: 'client-1', status: 'accepted', quote_items: [{
        quote_item_id: 'item-1', service_id: 'service-1', description: 'Remote monitoring',
        is_recurring: true, billing_frequency: frequency, quantity: 1, unit_price: 90000,
      }] };
      const error = await convert(db, 'tenant-1', 'quote-1').catch(error => error);
      expect(error).toMatchObject({ code: 'CLIENT_CADENCE_FREQUENCY_NOT_ALLOWED', quoteItemName: 'Remote monitoring', authoredFrequency: frequency, clientBillingCycle: 'monthly' });
      expect(state.writes).not.toHaveBeenCalled();
      expect(state.quote.status).toBe('accepted');
      let payload: any;
      if (name === 'workflow') {
        try { rethrowAsStandardError({ runId: 'run-1', actionId: 'crm.convert_quote' } as any, error); }
        catch (caught) { payload = caught; }
        expect(payload).toMatchObject({ category: 'ValidationError', code: error.code });
      } else {
        const action = clientCadenceFrequencyActionError(error) as any;
        payload = { code: error.code, details: action };
      }
      const message = localizeWorkflowCadenceError(payload, error.message, i18n.t.bind(i18n) as any);
      expect(message).toContain('Remote monitoring');
      expect(message).toContain('Monatlich');
      expect(message).toMatch(/Wöchentlich|Zweiwöchentlich/);
      expect(message).toContain('ändern Sie');
      expect(message).not.toContain('client\'s billing schedule');
    }
  });
});
