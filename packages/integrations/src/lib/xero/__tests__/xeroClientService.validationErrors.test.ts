import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AppError } from '@alga-psa/core';
import logger from '@alga-psa/core/logger';

import { XeroClientService, type XeroInvoicePayload } from '../xeroClientService';

const SENTINELS = {
  accessToken: 'SENTINEL-ACCESS-TOKEN-9f8e7d6c5b4a39281706f5e4d3c2b1a0aabbccdd',
  refreshToken: 'SENTINEL-REFRESH-TOKEN-0a1b2c3d4e5f60718293a4b5c6d7e8f9deadbeef',
  authHeader: 'Bearer SENTINEL-AUTH-HEADER-fedcba9876543210fedcba9876543210feedface',
  customerName: 'SENTINEL Contact Name Pty Ltd',
  lineDescription: 'SENTINEL Line Item Description 42'
};

function makeAxiosError(data: unknown, status = 400, headers: Record<string, string> = {}) {
  return {
    isAxiosError: true,
    message: `Request failed with status code ${status}`,
    config: {
      headers: { Authorization: SENTINELS.authHeader },
      data: `refresh_token=${SENTINELS.refreshToken}`
    },
    response: { status, headers, data }
  };
}

function normalize(error: unknown, payloads?: XeroInvoicePayload[]): AppError {
  return (Object.create(XeroClientService.prototype) as any).normalizeError(error, payloads) as AppError;
}

function expectNoSentinels(serialized: string): void {
  for (const sentinel of Object.values(SENTINELS)) {
    expect(serialized).not.toContain(sentinel);
  }
}

describe('XeroClientService.normalizeError validation error surfacing (T001, T002)', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('T001: preserves top-level Message, ErrorNumber, Type, and correlationId when Elements is empty and emits a sanitized warning log', () => {
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => logger as any);

    const error = makeAxiosError(
      {
        ErrorNumber: 10,
        Type: 'ValidationException',
        Message: `Auto sales tax invoices cannot be modified (header ${SENTINELS.authHeader})`,
        Elements: [],
        Contact: { Name: SENTINELS.customerName },
        access_token: SENTINELS.accessToken
      },
      400,
      { 'xero-correlation-id': 'corr-empty-100' }
    );

    const appError = normalize(error);
    const details = appError.details as Record<string, any>;
    const serializedError = JSON.stringify({
      code: appError.code,
      message: appError.message,
      details: appError.details
    });

    expect(appError.code).toBe('XERO_VALIDATION_ERROR');
    expect(appError.message).toContain('Xero rejected one or more invoices:');
    expect(appError.message).toContain('Auto sales tax invoices cannot be modified');
    expect(appError.message).toContain('[REDACTED]');
    expect(appError.message.length).toBeLessThanOrEqual(500);
    expect(details).toEqual({
      status: 400,
      correlationId: 'corr-empty-100',
      providerErrorCode: '10',
      providerErrorType: 'ValidationException',
      providerMessage: 'Auto sales tax invoices cannot be modified (header [REDACTED])',
      errors: []
    });
    expectNoSentinels(serializedError);

    expect(warnSpy).toHaveBeenCalledWith('[XeroClientService] Xero rejected request', {
      status: 400,
      correlationId: 'corr-empty-100',
      providerErrorCode: '10',
      providerMessage: 'Auto sales tax invoices cannot be modified (header [REDACTED])',
      errorCount: 0
    });
    expectNoSentinels(JSON.stringify(warnSpy.mock.calls));
  });

  it('T001: handles HTTP 400 validation payloads when Elements is omitted and falls back to generic message when no reason exists', () => {
    vi.spyOn(logger, 'warn').mockImplementation(() => logger as any);

    const omittedElementsError = normalize(
      makeAxiosError(
        {
          ErrorNumber: 14,
          Type: 'PostDataInvalidException',
          Message: 'The invoice total cannot be negative'
        },
        400,
        { 'Xero-Correlation-Id': 'corr-omitted-14' }
      )
    );

    expect(omittedElementsError.code).toBe('XERO_VALIDATION_ERROR');
    expect(omittedElementsError.message).toBe(
      'Xero rejected one or more invoices: The invoice total cannot be negative'
    );
    expect(omittedElementsError.details).toMatchObject({
      status: 400,
      correlationId: 'corr-omitted-14',
      providerErrorCode: '14',
      providerErrorType: 'PostDataInvalidException',
      providerMessage: 'The invoice total cannot be negative',
      errors: []
    });

    const emptyNoMessageError = normalize(
      makeAxiosError({ Elements: [] }, 400, { 'xero-correlation-id': 'corr-blank' })
    );
    expect(emptyNoMessageError.code).toBe('XERO_VALIDATION_ERROR');
    expect(emptyNoMessageError.message).toBe('Xero rejected one or more invoices');
    expect((emptyNoMessageError.details as any).providerMessage).toBeUndefined();
  });

  it('T002: resolves flat InvoiceNumber, flat InvoiceID, payload invoiceId fallback, and nested Invoice.InvoiceNumber while deduplicating and capping summaries', () => {
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => logger as any);
    const longReasonA = `AccountCode: ${'account mapping is archived for revenue line '.repeat(5).trim()}`;
    const longReasonB = `TaxType: ${'external tax code is disabled for region '.repeat(5).trim()}`;
    const longReasonC = `Date: ${'invoice date falls in a locked accounting period '.repeat(5).trim()} with ${SENTINELS.accessToken}`;

    const payloads = [
      { invoiceId: 'alga-inv-0' },
      { invoiceId: 'alga-inv-1' },
      { invoiceId: 'alga-inv-2' },
      undefined
    ] as unknown as XeroInvoicePayload[];

    const error = makeAxiosError(
      {
        ErrorNumber: 10,
        Type: 'ValidationException',
        Message: 'A validation exception occurred',
        Elements: [
          {
            InvoiceNumber: 'INV-FLAT-100',
            Contact: { Name: SENTINELS.customerName },
            LineItems: [{ Description: SENTINELS.lineDescription }],
            ValidationErrors: [
              { Message: longReasonA },
              { Message: longReasonA } // duplicate
            ]
          },
          {
            Invoice: { InvoiceNumber: 'INV-NESTED-200', InvoiceID: 'xero-nested-id' },
            ValidationErrors: [{ Message: longReasonB }]
          },
          {
            // No InvoiceNumber -> falls back to payloads[2].invoiceId before InvoiceID
            InvoiceID: 'xero-flat-id-300',
            ValidationErrors: [{ Message: longReasonC }]
          },
          {
            // No payload at index 3 -> falls back to flat InvoiceID
            InvoiceID: 'xero-flat-id-400',
            ValidationErrors: [{ Message: 'Invoice not of valid status for modification' }]
          }
        ]
      },
      400,
      { 'xero-correlation-id': 'corr-flat-multi' }
    );

    const appError = normalize(error, payloads);
    const details = appError.details as Record<string, any>;
    const serialized = JSON.stringify({
      code: appError.code,
      message: appError.message,
      details: appError.details
    });

    expect(appError.code).toBe('XERO_VALIDATION_ERROR');
    expect(appError.message.length).toBeLessThanOrEqual(500);
    expect(details.providerMessage.length).toBeLessThanOrEqual(500);
    expect(details.providerMessage.endsWith('…')).toBe(true);
    expect(details.errors.map((item: any) => item.documentId)).toEqual([
      'INV-FLAT-100',
      'INV-NESTED-200',
      'alga-inv-2',
      'xero-flat-id-400'
    ]);
    // Duplicate longReasonA appears only once in element 0's summary
    expect(details.errors[0].message.split(longReasonA).length - 1).toBe(1);
    expect(details.errors[2].validationErrors[0].message).toContain('[REDACTED]');
    expectNoSentinels(serialized);

    expect(warnSpy).toHaveBeenCalledWith(
      '[XeroClientService] Xero rejected request',
      expect.objectContaining({
        status: 400,
        correlationId: 'corr-flat-multi',
        providerErrorCode: '10',
        errorCount: 5
      })
    );
    expectNoSentinels(JSON.stringify(warnSpy.mock.calls));
  });

  it('T002: falls back to payload invoiceId when provider echoes an unsubmitted InvoiceNumber', () => {
    vi.spyOn(logger, 'warn').mockImplementation(() => logger as any);

    const payloads = [
      { invoiceId: 'doc-1', invoiceNumber: 'INV-1' },
      { invoiceId: 'doc-2', invoiceNumber: 'INV-2' }
    ] as unknown as XeroInvoicePayload[];

    const error = makeAxiosError(
      {
        ErrorNumber: 10,
        Type: 'ValidationException',
        Message: 'A validation exception occurred',
        Elements: [
          {
            InvoiceNumber: 'INV-UNEXPECTED-9999',
            ValidationErrors: [{ Message: 'Account code is required' }]
          },
          {
            InvoiceNumber: 'INV-2',
            ValidationErrors: [{ Message: 'TaxType is invalid' }]
          }
        ]
      },
      400,
      { 'xero-correlation-id': 'corr-unsubmitted-num' }
    );

    const appError = normalize(error, payloads);
    const details = appError.details as Record<string, any>;
    expect(details.errors.map((item: any) => item.documentId)).toEqual(['doc-1', 'INV-2']);
    expect(JSON.stringify(details)).not.toContain('INV-UNEXPECTED-9999');
  });
});
