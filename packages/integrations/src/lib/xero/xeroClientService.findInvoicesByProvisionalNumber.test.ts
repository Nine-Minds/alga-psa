import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import axios from 'axios';

const getSecretProviderInstanceMock = vi.hoisted(() => vi.fn());

vi.mock('@alga-psa/core/secrets', () => ({
  getSecretProviderInstance: getSecretProviderInstanceMock
}));

import {
  XeroClientService,
  XERO_CLIENT_ID_SECRET_NAME,
  XERO_CLIENT_SECRET_SECRET_NAME,
  XERO_CREDENTIALS_SECRET_NAME,
  XERO_REFERENCE_LOOKUP_MAX_CLAUSES,
  XERO_REFERENCE_LOOKUP_MAX_WHERE_LENGTH,
  buildProvisionalNumberWhereClauses
} from './xeroClientService';
import { buildXeroInvoiceReference, referenceCarriesNumber } from './xeroReference';

const TENANT = 'find-by-number-tenant';

const connections = {
  'conn-a': {
    connectionId: 'conn-a',
    xeroTenantId: 'tenant-a',
    accessToken: 'access-a',
    refreshToken: 'refresh-a',
    accessTokenExpiresAt: '2999-01-01T00:00:00.000Z',
    scope: 'offline_access accounting.settings accounting.transactions accounting.contacts'
  }
};

beforeEach(() => {
  vi.clearAllMocks();
  getSecretProviderInstanceMock.mockResolvedValue({
    getTenantSecret: vi.fn(async (_tenant: string, name: string) =>
      name === XERO_CREDENTIALS_SECRET_NAME ? JSON.stringify(connections) : undefined
    ),
    getAppSecret: vi.fn(async (name: string) => {
      if (name === XERO_CLIENT_ID_SECRET_NAME) return 'app-client-id';
      if (name === XERO_CLIENT_SECRET_SECRET_NAME) return 'app-client-secret';
      return undefined;
    }),
    setTenantSecret: vi.fn(async () => undefined)
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('buildProvisionalNumberWhereClauses', () => {
  it('matches the number alone or the number then " | PO ", filtered to ACCREC', () => {
    expect(buildProvisionalNumberWhereClauses(['INV-1', 'INV-2'])).toEqual([
      'Type=="ACCREC" AND (' +
        'Reference=="INV-1" OR Reference.StartsWith("INV-1 | PO ") OR ' +
        'Reference=="INV-2" OR Reference.StartsWith("INV-2 | PO "))'
    ]);
  });

  it('escapes double quotes in the number', () => {
    const [where] = buildProvisionalNumberWhereClauses(['INV"1']);
    expect(where).toBe('Type=="ACCREC" AND (Reference=="INV\\"1" OR Reference.StartsWith("INV\\"1 | PO "))');
  });

  it('splits by number count', () => {
    const numbers = Array.from({ length: XERO_REFERENCE_LOOKUP_MAX_CLAUSES * 2 + 1 }, (_, i) => `R${i}`);
    const chunks = buildProvisionalNumberWhereClauses(numbers);
    expect(chunks).toHaveLength(3);
    expect(chunks.join(' ').match(/Reference==/g)).toHaveLength(numbers.length);
  });

  it('splits by where length', () => {
    const numbers = Array.from({ length: 20 }, (_, i) => `${'x'.repeat(150)}-${i}`);
    const chunks = buildProvisionalNumberWhereClauses(numbers);
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(XERO_REFERENCE_LOOKUP_MAX_WHERE_LENGTH);
    }
    expect(chunks.join(' ').match(/Reference==/g)).toHaveLength(numbers.length);
  });
});

describe('referenceCarriesNumber', () => {
  it('accepts the number alone and the number followed by a PO suffix', () => {
    expect(referenceCarriesNumber('INV-1', 'INV-1')).toBe(true);
    expect(referenceCarriesNumber('INV-1 | PO x', 'INV-1')).toBe(true);
  });

  it('does not match longer numbers or lookalikes', () => {
    expect(referenceCarriesNumber('INV-10', 'INV-1')).toBe(false);
    expect(referenceCarriesNumber('INV-10 | PO x', 'INV-1')).toBe(false);
    expect(referenceCarriesNumber('INV-1 PO x', 'INV-1')).toBe(false);
    expect(referenceCarriesNumber(undefined, 'INV-1')).toBe(false);
  });

  it('still matches a Reference truncated at 255 characters', () => {
    const number = 'N'.repeat(240);
    const truncated = buildXeroInvoiceReference(number, 'P'.repeat(100));
    expect(truncated).toHaveLength(255);
    expect(referenceCarriesNumber(truncated, number)).toBe(true);
  });
});

describe('XeroClientService.findInvoicesByProvisionalNumber', () => {
  it('sends one GET /Invoices with the ACCREC where clause and maps results', async () => {
    const requestMock = vi.spyOn(axios, 'request').mockResolvedValue({
      data: {
        Invoices: [
          {
            InvoiceID: 'xero-1',
            InvoiceNumber: 'INV-0042',
            Reference: 'INV-PROV-1 | PO 7',
            Status: 'DRAFT',
            Contact: { ContactID: 'c-1' }
          }
        ]
      }
    } as any);
    const client = await XeroClientService.create(TENANT, 'conn-a');
    const result = await client.findInvoicesByProvisionalNumber(['INV-PROV-1']);

    expect(requestMock).toHaveBeenCalledTimes(1);
    const config = requestMock.mock.calls[0][0] as any;
    expect(config.method).toBe('GET');
    expect(config.url).toBe('/Invoices');
    expect(config.params.where).toBe(
      'Type=="ACCREC" AND (Reference=="INV-PROV-1" OR Reference.StartsWith("INV-PROV-1 | PO "))'
    );
    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({ invoiceId: 'xero-1', invoiceNumber: 'INV-0042', reference: 'INV-PROV-1 | PO 7' });
    expect((result[0].raw as any).Contact.ContactID).toBe('c-1');
  });

  it('drops results the anchored rule rejects (INV-1 never finds INV-10)', async () => {
    vi.spyOn(axios, 'request').mockResolvedValue({
      data: {
        Invoices: [
          { InvoiceID: 'a', Reference: 'INV-1', Status: 'DRAFT' },
          { InvoiceID: 'b', Reference: 'INV-10', Status: 'DRAFT' },
          { InvoiceID: 'c', Reference: 'INV-10 | PO x', Status: 'DRAFT' },
          { InvoiceID: 'd', Reference: 'INV-1 | PO x', Status: 'DRAFT' }
        ]
      }
    } as any);
    const client = await XeroClientService.create(TENANT, 'conn-a');
    const result = await client.findInvoicesByProvisionalNumber(['INV-1']);
    expect(result.map((invoice) => invoice.invoiceId).sort()).toEqual(['a', 'd']);
  });

  it('makes no request for an empty list and de-duplicates numbers', async () => {
    const requestMock = vi.spyOn(axios, 'request').mockResolvedValue({ data: { Invoices: [] } } as any);
    const client = await XeroClientService.create(TENANT, 'conn-a');
    expect(await client.findInvoicesByProvisionalNumber([])).toEqual([]);
    expect(requestMock).not.toHaveBeenCalled();

    await client.findInvoicesByProvisionalNumber(['A', 'A']);
    expect((requestMock.mock.calls[0][0] as any).params.where.match(/Reference==/g)).toHaveLength(1);
  });

  it('issues one request per chunk', async () => {
    const requestMock = vi.spyOn(axios, 'request').mockResolvedValue({ data: { Invoices: [] } } as any);
    const client = await XeroClientService.create(TENANT, 'conn-a');
    const numbers = Array.from({ length: XERO_REFERENCE_LOOKUP_MAX_CLAUSES + 1 }, (_, i) => `R${i}`);
    await client.findInvoicesByProvisionalNumber(numbers);
    expect(requestMock).toHaveBeenCalledTimes(2);
  });
});
