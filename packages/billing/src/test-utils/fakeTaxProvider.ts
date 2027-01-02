/**
 * An in-memory, deterministic tax provider for tests. Nothing outside tests may
 * import or register it.
 */
import { TaxProviderError } from '../lib/tax-provider/errors';
import type {
  TaxProvider,
  TaxProviderCalculation,
  TaxProviderDefinition,
  TaxProviderDocumentInput,
} from '../lib/tax-provider/types';

/**
 * - `down`: every call fails as retryable and nothing is done.
 * - `lost_response`: the work IS done, then the call fails as unknown outcome.
 * - `locked`: `checkReopen`, `reopen` and `void` are refused as locked.
 */
export type FakeTaxProviderFault = 'down' | 'lost_response' | 'locked';

export interface FakeTaxProviderDocument {
  kind: 'invoice' | 'refund';
  status: 'calculated' | 'committed' | 'voided';
  calculation: TaxProviderCalculation;
}

export function createFakeTaxProvider({
  id = 'fake',
  ratePercent = 10,
  rateForDate,
}: {
  id?: string;
  ratePercent?: number;
  /** Optional date-based rate resolver (`documentDate` for sales, `taxDate` for refunds). */
  rateForDate?: (date: string) => number;
} = {}) {
  const store = new Map<string, Map<string, FakeTaxProviderDocument>>();
  let fault: FakeTaxProviderFault | null = null;
  let remaining = 0;

  const documentsFor = (tenant: string) => {
    let documents = store.get(tenant);
    if (!documents) store.set(tenant, (documents = new Map()));
    return documents;
  };

  const take = (kind: FakeTaxProviderFault) => {
    if (fault !== kind || remaining <= 0) return false;
    remaining -= 1;
    return true;
  };

  async function run<T>(write: boolean, work: () => T): Promise<T> {
    if (take('down')) {
      throw new TaxProviderError('The fake provider is down.', { reason: 'unavailable', retryable: true });
    }
    const result = work();
    if (take('lost_response')) {
      throw new TaxProviderError('The fake provider did not answer.', {
        reason: 'unavailable',
        retryable: true,
        ambiguous: write,
      });
    }
    return structuredClone(result);
  }

  const calculateTax = (input: TaxProviderDocumentInput, sign: 1 | -1, taxDate = input.documentDate): TaxProviderCalculation => {
    const appliedRate = rateForDate ? rateForDate(taxDate) : ratePercent;
    const lines = input.lines.map((line) => {
      const taxable = line.isExempt || input.exemption.isExempt ? 0 : line.amount;
      // Round before applying the sign, so a refund mirrors its invoice exactly.
      const taxableAmount = sign * taxable;
      const taxAmount = sign * Math.round((taxable * appliedRate) / 100);
      return {
        lineId: line.lineId,
        taxableAmount,
        taxAmount,
        jurisdictions: [{
          jurisdictionType: 'state',
          jurisdictionCode: 'FAKE',
          jurisdictionName: 'Fake State',
          taxName: 'Fake tax',
          ratePercent: appliedRate,
          taxableAmount,
          taxAmount,
        }],
      };
    });
    return {
      documentCode: input.documentCode,
      currencyCode: input.currencyCode,
      totalAmount: sign * input.lines.reduce((sum, line) => sum + line.amount, 0),
      taxableAmount: lines.reduce((sum, line) => sum + line.taxableAmount, 0),
      taxAmount: lines.reduce((sum, line) => sum + line.taxAmount, 0),
      lines,
    };
  };

  const refuse = (message: string, reason: 'rejected' | 'not_found' | 'locked') => {
    throw new TaxProviderError(message, { reason });
  };

  const forTenant = (tenant: string): TaxProvider => {
    const documents = documentsFor(tenant);
    const existing = (documentCode: string) =>
      documents.get(documentCode) ?? refuse(`No document ${documentCode}.`, 'not_found');

    return {
      testConnection: () => run(false, () => undefined),
      estimate: (input) => run(false, () => calculateTax(input, 1)),
      calculate: (input) => run(true, () => {
        const status = documents.get(input.documentCode)?.status;
        if (status && status !== 'calculated') refuse(`Document ${input.documentCode} is ${status}.`, 'rejected');
        const calculation = calculateTax(input, 1);
        documents.set(input.documentCode, { kind: 'invoice', status: 'calculated', calculation });
        return calculation;
      }),
      commit: ({ documentCode }) => run(true, () => {
        const document = existing(documentCode);
        if (document.status === 'voided') refuse(`Document ${documentCode} is voided.`, 'rejected');
        document.status = 'committed';
      }),
      checkReopen: ({ documentCode }) => run(false, () => {
        if (take('locked')) refuse(`Document ${documentCode} is locked.`, 'locked');
        const document = existing(documentCode);
        if (document.status === 'voided') refuse(`Document ${documentCode} is voided.`, 'rejected');
      }),
      reopen: ({ documentCode }) => run(true, () => {
        if (take('locked')) refuse(`Document ${documentCode} is locked.`, 'locked');
        const document = existing(documentCode);
        if (document.status === 'voided') refuse(`Document ${documentCode} is voided.`, 'rejected');
        document.status = 'calculated';
      }),
      void: ({ documentCode }) => run(true, () => {
        if (take('locked')) refuse(`Document ${documentCode} is locked.`, 'locked');
        const document = documents.get(documentCode);
        if (document) document.status = 'voided';
      }),
      refund: (input) => run(true, () => {
        const recorded = documents.get(input.documentCode);
        if (recorded) {
          if (recorded.kind !== 'refund') refuse(`Document ${input.documentCode} is not a refund.`, 'rejected');
          return recorded.calculation;
        }
        const calculation = calculateTax(input, -1, input.taxDate);
        documents.set(input.documentCode, { kind: 'refund', status: 'committed', calculation });
        return calculation;
      }),
    };
  };

  const definition: TaxProviderDefinition = { id, forTenant };

  return {
    definition,
    /** Applies to the next `times` calls it affects; `null` clears it. */
    setFault(next: FakeTaxProviderFault | null, { times = Number.POSITIVE_INFINITY } = {}) {
      fault = next;
      remaining = times;
    },
    /** A copy of what the provider holds for one tenant. */
    documents(tenant: string): Map<string, FakeTaxProviderDocument> {
      return structuredClone(documentsFor(tenant));
    },
  };
}
