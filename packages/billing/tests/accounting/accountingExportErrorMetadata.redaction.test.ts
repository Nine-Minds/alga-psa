import { describe, expect, it } from 'vitest';
import { AppError } from '@alga-psa/core';

import { AccountingExportService } from '../../src/services/accountingExportService';

const SENTINELS = {
  accessToken: 'SENTINEL-ACCESS-TOKEN-9f8e7d6c5b4a39281706f5e4d3c2b1a0aabbccdd',
  refreshToken: 'SENTINEL-REFRESH-TOKEN-0a1b2c3d4e5f60718293a4b5c6d7e8f9deadbeef',
  clientSecret: 'SENTINEL-CLIENT-SECRET-abcdef0123456789abcdef0123456789cafebabe',
  authHeader: 'Bearer SENTINEL-AUTH-HEADER-fedcba9876543210fedcba9876543210feedface',
  customerName: 'SENTINEL Customer Acme Ltd',
  invoiceDetail: 'SENTINEL Invoice INV-4242 for 12 widgets'
};

function expectNoSentinels(serialized: string): void {
  for (const sentinel of Object.values(SENTINELS)) {
    expect(serialized).not.toContain(sentinel);
  }
}

/**
 * In-memory stand-in for AccountingExportRepository: captures exactly what
 * would be inserted into accounting_export_errors and serves it back the way
 * the batch-detail API reads it.
 */
function makeFakeRepository() {
  const errors: any[] = [];
  const lineUpdates: any[] = [];
  return {
    errors,
    lineUpdates,
    async addError(input: any) {
      const row = { ...input, error_id: `err-${errors.length + 1}`, resolution_state: 'open' };
      errors.push(row);
      return row;
    },
    async updateLine(lineId: string, updates: any) {
      lineUpdates.push({ lineId, ...updates });
      return { line_id: lineId, ...updates };
    },
    async listErrors() {
      return errors;
    }
  };
}

describe('accounting export error metadata redaction', () => {
  it('persists allowlisted diagnostics only, even when adapter errors carry raw provider payloads', async () => {
    const repository = makeFakeRepository();
    const service = new AccountingExportService(repository as any, {} as any);

    // An adapter error the way a compromised/legacy normalizer could have
    // produced it: validation details plus a raw provider element and tokens.
    const adapterError = new AppError('XERO_VALIDATION_ERROR', 'Xero rejected one or more invoices', {
      status: 400,
      correlationId: 'xero-corr-9',
      errors: [
        {
          documentId: 'doc-1',
          message: 'Account code is required',
          validationErrors: [
            {
              message: 'Account code is required',
              field: 'AccountCode',
              raw: { Contact: { Name: SENTINELS.customerName } }
            }
          ],
          raw: {
            Invoice: {
              Contact: { Name: SENTINELS.customerName },
              LineItems: [{ Description: SENTINELS.invoiceDetail }]
            },
            access_token: SENTINELS.accessToken,
            headers: { Authorization: SENTINELS.authHeader }
          }
        }
      ]
    });

    await (service as any).persistAdapterFailure({
      batchId: 'batch-1',
      adapterType: 'xero',
      context: { batch: { batch_id: 'batch-1' }, lines: [] },
      transformResult: {
        documents: [{ documentId: 'doc-1', lineIds: ['line-1'] }]
      },
      error: adapterError
    });

    expect(repository.errors).toHaveLength(1);
    const persisted = repository.errors[0];
    const serialized = JSON.stringify(persisted);

    // Sentinels are gone from what lands in the database…
    expectNoSentinels(serialized);
    expect(persisted.metadata.raw).toBeUndefined();
    expect(persisted.metadata.originalError).toBeUndefined();

    // …while the support-relevant diagnostics survive.
    expect(persisted.metadata.adapterType).toBe('xero');
    expect(persisted.metadata.adapterCode).toBe('XERO_VALIDATION_ERROR');
    expect(persisted.metadata.correlationId).toBe('xero-corr-9');
    expect(persisted.metadata.documentId).toBe('doc-1');
    expect(persisted.metadata.validationErrors).toEqual([
      { message: 'Account code is required', field: 'AccountCode' }
    ]);
    expect(persisted.message).toContain('Account code is required');

    // Readback path (what the billing settings API returns) is clean too.
    const readBack = await repository.listErrors();
    expectNoSentinels(JSON.stringify(readBack));
  });

  it('scrubs token-bearing validation message text from persisted metadata, messages, and line notes', async () => {
    const repository = makeFakeRepository();
    const service = new AccountingExportService(repository as any, {} as any);

    // Provider validation text that quotes credentials verbatim — the message
    // strings themselves are the leak vector here, not sibling raw keys.
    const adapterError = new AppError('XERO_VALIDATION_ERROR', 'Xero rejected one or more invoices', {
      status: 400,
      correlationId: 'xero-corr-77',
      errors: [
        {
          documentId: 'doc-2',
          message: `Request rejected with header ${SENTINELS.authHeader}`,
          validationErrors: [
            {
              message: `Invalid grant: access token ${SENTINELS.accessToken} expired (client secret ${SENTINELS.clientSecret})`,
              field: 'AccountCode'
            },
            { message: 42 },
            null
          ]
        }
      ]
    });

    await (service as any).persistAdapterFailure({
      batchId: 'batch-3',
      adapterType: 'xero',
      context: { batch: { batch_id: 'batch-3' }, lines: [] },
      transformResult: {
        documents: [{ documentId: 'doc-2', lineIds: ['line-7'] }]
      },
      error: adapterError
    });

    expect(repository.errors).toHaveLength(1);
    const persisted = repository.errors[0];

    // Sentinels are gone from the durable row (metadata AND message column)…
    expectNoSentinels(JSON.stringify(persisted));
    // …and from the line notes written alongside it.
    expectNoSentinels(JSON.stringify(repository.lineUpdates));

    // Malformed validation entries reduce deterministically.
    expect(persisted.metadata.validationErrors).toHaveLength(3);
    expect(persisted.metadata.validationErrors[1]).toEqual({ message: 'Validation error', field: undefined });
    expect(persisted.metadata.validationErrors[2]).toEqual({ message: 'Validation error', field: undefined });

    // Diagnostics survive: field, code, correlation, and a sanitized message.
    expect(persisted.metadata.validationErrors[0].field).toBe('AccountCode');
    expect(persisted.metadata.validationErrors[0].message).toContain('Invalid grant');
    expect(persisted.metadata.validationErrors[0].message).toContain('[REDACTED]');
    expect(persisted.metadata.correlationId).toBe('xero-corr-77');
    expect(persisted.message).toContain('[REDACTED]');
  });

  it('scrubs token-bearing delivery failure messages before persisting them', async () => {
    const repository = makeFakeRepository();
    const service = new AccountingExportService(repository as any, {} as any);

    await (service as any).persistDeliveryDocumentFailure('batch-4', 'qbo', {
      documentId: 'doc-11',
      lineIds: ['line-9'],
      code: 'QBO_AUTH_ERROR',
      message: `Token refresh failed: refresh token ${SENTINELS.refreshToken} rejected`,
      metadata: { intuitTid: 'tid-88' }
    });

    expect(repository.errors).toHaveLength(1);
    expectNoSentinels(JSON.stringify(repository.errors));
    expectNoSentinels(JSON.stringify(repository.lineUpdates));
    expect(repository.errors[0].message).toContain('Token refresh failed');
    expect(repository.errors[0].message).toContain('[REDACTED]');
    expect(repository.errors[0].metadata.intuitTid).toBe('tid-88');
  });

  it('strips raw payload keys from delivery document failure metadata', async () => {
    const repository = makeFakeRepository();
    const service = new AccountingExportService(repository as any, {} as any);

    await (service as any).persistDeliveryDocumentFailure('batch-2', 'qbo', {
      documentId: 'doc-9',
      lineIds: [],
      code: 'QBO_VALIDATION_ERROR',
      message: 'QuickBooks rejected the invoice',
      metadata: {
        intuitTid: 'tid-55',
        raw: { body: SENTINELS.invoiceDetail, refresh_token: SENTINELS.refreshToken },
        originalError: { config: { headers: { Authorization: SENTINELS.authHeader } } }
      }
    });

    expect(repository.errors).toHaveLength(1);
    const persisted = repository.errors[0];
    expectNoSentinels(JSON.stringify(persisted));
    expect(persisted.metadata.raw).toBeUndefined();
    expect(persisted.metadata.originalError).toBeUndefined();
    expect(persisted.metadata.intuitTid).toBe('tid-55');
    expect(persisted.metadata.documentId).toBe('doc-9');
  });

  it('persists a sanitized batch-level error row when AppError.details.errors is empty', async () => {
    const repository = makeFakeRepository();
    const service = new AccountingExportService(repository as any, {} as any);

    const adapterError = new AppError(
      'XERO_VALIDATION_ERROR',
      'Xero rejected one or more invoices: Auto sales tax invoice is locked',
      {
        status: 400,
        correlationId: 'xero-corr-empty',
        providerErrorCode: '10',
        providerMessage: `Auto sales tax invoice is locked (${SENTINELS.authHeader})`,
        errors: []
      }
    );

    await (service as any).persistAdapterFailure({
      batchId: 'batch-empty',
      adapterType: 'xero',
      context: {
        batch: { batch_id: 'batch-empty' },
        lines: [{ line_id: 'line-empty-1', status: 'pending' }]
      },
      transformResult: null,
      error: adapterError
    });

    expect(repository.errors).toHaveLength(1);
    const persisted = repository.errors[0];
    expectNoSentinels(JSON.stringify(persisted));
    expectNoSentinels(JSON.stringify(repository.lineUpdates));
    expect(persisted.line_id).toBeNull();
    expect(persisted.code).toBe('XERO_VALIDATION_ERROR');
    expect(persisted.message).toContain('Auto sales tax invoice is locked');
    expect(persisted.message).toContain('[REDACTED]');
    expect(persisted.metadata).toMatchObject({
      adapterType: 'xero',
      adapterCode: 'XERO_VALIDATION_ERROR',
      correlationId: 'xero-corr-empty',
      providerErrorCode: '10',
      status: 400
    });
    expect(repository.lineUpdates).toEqual([
      expect.objectContaining({
        lineId: 'line-empty-1',
        status: 'failed',
        external_document_ref: null
      })
    ]);
  });

  it('resolves flat InvoiceNumber details to export lines via document payload metadata', async () => {
    const repository = makeFakeRepository();
    const service = new AccountingExportService(repository as any, {} as any);

    const adapterError = new AppError('XERO_VALIDATION_ERROR', 'Xero rejected one or more invoices: Account is archived', {
      status: 400,
      correlationId: 'xero-corr-flat',
      providerErrorCode: '10',
      errors: [
        {
          documentId: 'INV-FLAT-77',
          message: 'Account is archived',
          validationErrors: [{ message: 'Account is archived', field: 'AccountCode' }]
        }
      ]
    });

    await (service as any).persistAdapterFailure({
      batchId: 'batch-flat',
      adapterType: 'xero',
      context: { batch: { batch_id: 'batch-flat' }, lines: [] },
      transformResult: {
        documents: [
          {
            documentId: 'alga-invoice-uuid-77',
            lineIds: ['line-a', 'line-b'],
            payload: {
              invoice: {
                invoiceId: 'alga-invoice-uuid-77',
                invoiceNumber: 'INV-FLAT-77'
              }
            }
          }
        ]
      },
      error: adapterError
    });

    expect(repository.errors).toHaveLength(2);
    expect(repository.errors.map((row) => row.line_id)).toEqual(['line-a', 'line-b']);
    expect(repository.lineUpdates.map((row) => row.lineId)).toEqual(['line-a', 'line-b']);
    expect(repository.lineUpdates.every((row) => row.status === 'failed')).toBe(true);
  });
});
