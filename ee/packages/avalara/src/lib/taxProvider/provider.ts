/**
 * The tax provider contract on top of one tenant's `AvataxClient`.
 *
 * An invoice is a `SalesInvoice` and a credit note a `ReturnInvoice`, both under
 * the caller's document code. AvaTax codes are unique per type, and a reference
 * carries only the code, so commit, reopen and void look at both.
 */
import { TaxProviderError } from '@alga-psa/billing/lib/tax-provider/errors';
import type {
  TaxProvider,
  TaxProviderDocumentInput,
  TaxProviderRefundInput,
} from '@alga-psa/billing/lib/tax-provider/types';
import type { AvataxClient } from '../client';
import { AvataxError, type AvataxTransaction } from '../contracts';
import { classified } from './errors';
import { toAddressCheck, toAvataxAddress, toAvataxTransaction, toCalculation } from './mapping';

const DOCUMENT_TYPES = ['SalesInvoice', 'ReturnInvoice'] as const;

interface RecordedDocument {
  type: (typeof DOCUMENT_TYPES)[number];
  transaction: AvataxTransaction;
}

const refuse = (message: string, reason: 'rejected' | 'not_found' | 'locked' = 'rejected'): never => {
  throw new TaxProviderError(message, { reason });
};

/** `calculate` may only write where nothing is committed or voided. */
function assertDraft(documentCode: string, transaction: AvataxTransaction | null): void {
  if (!transaction) return;
  if (transaction.locked) refuse(`Document ${documentCode} is locked: its tax period has been filed.`, 'locked');
  if (transaction.status !== 'Saved' && transaction.status !== 'Posted') {
    refuse(`Document ${documentCode} is ${transaction.status.toLowerCase()} in Avalara.`);
  }
}

export function createAvataxTaxProvider(client: AvataxClient, companyCode: string): TaxProvider {
  const get = (documentCode: string, type: (typeof DOCUMENT_TYPES)[number]) =>
    client.getTransaction(companyCode, documentCode, type);

  /** A mistyped company must not pass for a company that lacks a document. */
  async function assertCompany(): Promise<void> {
    const wanted = companyCode.toLowerCase();
    const companies = await client.listCompanies();
    if (!companies.some((company) => company.companyCode.toLowerCase() === wanted)) {
      throw new TaxProviderError(`Avalara has no active company with the code "${companyCode}".`, {
        reason: 'bad_credentials',
      });
    }
  }

  async function recorded(documentCode: string): Promise<RecordedDocument[]> {
    const found = await Promise.all(DOCUMENT_TYPES.map(async (type) => {
      const transaction = await get(documentCode, type);
      return transaction ? [{ type, transaction }] : [];
    }));
    return found.flat();
  }

  /** The documents that are not voided; refuses when there is none to act on. */
  async function live(documentCode: string): Promise<RecordedDocument[]> {
    const documents = await recorded(documentCode);
    const standing = documents.filter(({ transaction }) => transaction.status !== 'Cancelled');
    if (standing.length === 0) {
      if (documents.length) refuse(`Document ${documentCode} is voided in Avalara.`);
      await assertCompany();
      refuse(`Avalara has no document ${documentCode}.`, 'not_found');
    }
    return standing;
  }

  /** Live, unlocked documents eligible to be reopened. Read-only. */
  async function reopenable(documentCode: string): Promise<RecordedDocument[]> {
    const documents = await live(documentCode);
    if (documents.some(({ transaction }) => transaction.locked)) {
      refuse(`Document ${documentCode} is locked: its tax period has been filed.`, 'locked');
    }
    return documents;
  }

  async function saveDraft(input: TaxProviderDocumentInput) {
    const code = input.documentCode;
    const document = toAvataxTransaction(input, companyCode, 1);
    assertDraft(code, await get(code, 'SalesInvoice'));
    try {
      // A plain create, so Avalara itself refuses if a commit got in since the read.
      return await client.create(document, { type: 'SalesInvoice' });
    } catch (error) {
      if (!(error instanceof AvataxError) || error.code !== 'conflict') throw error;
      assertDraft(code, await get(code, 'SalesInvoice'));
      return client.createOrAdjust(document, { type: 'SalesInvoice' });
    }
  }

  async function recordReturn(input: TaxProviderRefundInput) {
    const code = input.documentCode;
    const existing = await get(code, 'ReturnInvoice');
    // A repeat answers with what was recorded, which also works once it is filed.
    if (existing?.status === 'Committed') return toCalculation(input, existing, false);
    if (existing?.status === 'Cancelled') refuse(`Document ${code} is voided in Avalara.`);
    const sale = await get(code, 'SalesInvoice');
    if (sale?.status === 'Committed') refuse(`Document ${code} is a committed sales invoice, not a refund.`);

    const transaction = await client.createOrAdjust(
      {
        ...toAvataxTransaction(input, companyCode, -1),
        ...(input.originalDocumentCode ? { referenceCode: input.originalDocumentCode } : {}),
        taxOverride: {
          type: 'TaxDate',
          taxDate: input.taxDate,
          reason: input.taxDateSource === 'original_invoice' ? 'Credit for an earlier invoice' : 'Credit note',
        },
      },
      { type: 'ReturnInvoice', commit: true },
    );
    return toCalculation(input, transaction, true);
  }

  return {
    searchTaxCodes: ({ text, by, limit }) => classified(false, async () => {
      const codes = await client.searchTaxCodes(text, limit, by === 'code' ? 'taxCode' : 'description');
      return codes.map(({ taxCode, description }) => ({ code: taxCode, description: description ?? null }));
    }),

    checkAddress: (address) => classified(false, async () => toAddressCheck(await client.resolveAddress(toAvataxAddress(address)))),

    testConnection: () => classified(false, async () => {
      await client.testConnection();
      await assertCompany();
    }),

    estimate: (input) => classified(false, async () => {
      // Nothing to ask about, and an estimate records nothing.
      if (input.lines.length === 0) {
        return toCalculation(input, { code: input.documentCode, type: 'SalesOrder', status: 'Temporary', totalAmount: 0, totalTax: 0 }, false);
      }
      return toCalculation(input, await client.estimate(toAvataxTransaction(input, companyCode, 1)), false);
    }),

    calculate: (input) => classified(true, async () => toCalculation(input, await saveDraft(input), true)),

    commit: ({ documentCode }) => classified(true, async () => {
      // A committed return must not hide an uncommitted sales draft under the same code.
      const draft = (await live(documentCode)).find(({ transaction }) => transaction.status !== 'Committed');
      if (draft) await client.commit(companyCode, documentCode, draft.type);
    }),

    checkReopen: ({ documentCode }) => classified(false, async () => {
      await reopenable(documentCode);
    }),

    reopen: ({ documentCode }) => classified(true, async () => {
      const documents = await reopenable(documentCode);
      // AvaTax refuses to uncommit what is not committed, so a repeat must not ask.
      for (const { type, transaction } of documents) {
        if (transaction.status === 'Committed') await client.uncommit(companyCode, documentCode, type);
      }
    }),

    void: ({ documentCode, reason }) => classified(true, async () => {
      const documents = await recorded(documentCode);
      if (documents.length === 0) return assertCompany();
      if (documents.some(({ transaction }) => transaction.locked)) {
        refuse(`Document ${documentCode} is locked: its tax period has been filed.`, 'locked');
      }
      for (const { type, transaction } of documents) {
        if (transaction.status === 'Cancelled') continue;
        try {
          await client.void(companyCode, documentCode, reason === 'deleted' ? 'DocDeleted' : 'DocVoided', type);
        } catch (error) {
          if (!(error instanceof AvataxError) || error.code !== 'already_voided') throw error;
        }
      }
    }),

    refund: (input) => classified(true, () => recordReturn(input)),
  };
}
