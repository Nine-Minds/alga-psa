import { describe, expect, it } from 'vitest';
import { agreedTo, pairReplacements, type Identified } from './tenantImportReplacements';

const pairs = (entity: 'services' | 'suppliers', here: Identified[], packaged: Identified[]) => {
  const { records, codes } = pairReplacements(entity, here, packaged);
  // The order they are read in must not matter: the review reads the package, the import the staged records.
  expect(pairReplacements(entity, [...here].reverse(), [...packaged].reverse())).toEqual({ records, codes });
  return { records: records.map(({ id, packageRecordId, code }) => [id, packageRecordId, code]), codes: codes.map(({ id, code, incoming }) => [id, code, incoming]) };
};

describe('what a full import writes over', () => {
  it('replaces the product with the same code, and only takes the code from a second one', () => {
    expect(pairs('services', [{ id: 'a', name: 'Some router', sku: 'RT-1' }, { id: 'b', name: 'Scanned router', sku: 'OWN', barcode: '05' }, { id: 'c', name: 'Router' }],
      [{ id: 'p', name: 'Router', sku: 'RT-1', barcode: '05' }])).toEqual({ records: [['a', 'p', 'sku']], codes: [['b', 'barcode', 'Router']] });
  });

  it('prefers the product of the same name when two have one of its codes', () => {
    expect(pairs('services', [{ id: 'a', name: 'Other', sku: 'RT-1' }, { id: 'b', name: 'router', barcode: '05' }],
      [{ id: 'p', name: 'Router', sku: 'RT-1', barcode: '05' }])).toEqual({ records: [['b', 'p', 'barcode']], codes: [['a', 'sku', 'Router']] });
  });

  it('replaces one product once, when two of the package have its codes', () => {
    expect(pairs('services', [{ id: 'a', name: 'Switch here', sku: 'SW', barcode: '04' }],
      [{ id: 'p', name: 'Boxed', barcode: '04' }, { id: 'q', name: 'Switch', sku: 'SW' }])).toEqual({ records: [['a', 'q', 'sku']], codes: [] });
  });

  it('gives a vendor to the packaged one that is spelled the same, and to another spelling only without it', () => {
    expect(pairs('suppliers', [{ id: 'a', name: 'ACME' }, { id: 'b', name: 'corner shop ' }],
      [{ id: 'p', name: 'Acme' }, { id: 'q', name: 'ACME' }, { id: 'r', name: 'Corner Shop' }])).toEqual({ records: [['a', 'q', undefined], ['b', 'r', undefined]], codes: [] });
  });

  it('gives an offer to the packaged one with the same key only', () => {
    const { records, codes } = pairReplacements('marketplace_supplier_offers', [{ id: 'a', name: 'Seat', offerKey: 'csv:acme:seat:standard' }, { id: 'b', name: 'Backup', offerKey: 'csv:acme:backup:standard' }],
      [{ id: 'p', name: 'Backup', offerKey: 'csv:acme:seat:standard' }]);
    expect({ records, codes }).toEqual({ records: [{ entity: 'marketplace_supplier_offers', id: 'a', name: 'Seat', packageRecordId: 'p', incoming: 'Backup' }], codes: [] });
  });

  it('asks again when a product got marketplace pricing of its own after the list was agreed to', () => {
    const plain = pairReplacements('services', [{ id: 'a', name: 'Seat', sku: 'S' }], [{ id: 'p', name: 'Seat', sku: 'S' }]);
    const priced = { ...plain, records: [{ ...plain.records[0], pricing: true as const }] };
    expect(agreedTo(priced, plain)).toBe(false);
    expect(agreedTo(priced, priced)).toBe(true);
    expect(agreedTo(plain, priced)).toBe(true);
  });

  it('knows a list the admin did not agree to', () => {
    const [here, packaged] = [[{ id: 'a', name: 'Acme' }], [{ id: 'p', name: 'Acme' }]];
    const found = pairReplacements('suppliers', here, packaged);
    expect(agreedTo(found, found)).toBe(true);
    expect(agreedTo(undefined, found)).toBe(true);
    expect(agreedTo(found, undefined)).toBe(false);
    // The same record here, but it would become another one.
    expect(agreedTo(pairReplacements('suppliers', here, [{ id: 'other', name: 'Acme' }]), found)).toBe(false);
    const lost = { records: [], codes: [{ id: 'b', name: 'B', code: 'sku' as const, value: '1', incoming: 'P' }] };
    expect(agreedTo(lost, found)).toBe(false);
    expect(agreedTo(lost, { ...found, codes: [{ ...lost.codes[0], code: 'barcode' }] })).toBe(false);
  });
});
