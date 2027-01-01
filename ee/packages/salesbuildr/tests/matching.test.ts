import { describe, expect, it } from 'vitest';
import { externalIdentifierEntries, indexCompanies, indexContacts, indexProducts, matchCompany, matchContact, matchProduct, sourceFamily } from '../src/lib/matching';

const none = new Set<string>();

describe('companies', () => {
  const index = indexCompanies([
    { id: '1', name: 'Wonderland', externalIdentifiers: { connectwise: 250 } },
    { id: '2', name: 'Emerald  CITY ', externalIdentifiers: { autotask: '250', halo: { id: 1 } } },
    { id: '3', name: 'Twins' }, { id: '4', name: 'twins' },
  ]);

  it('prefers a source-system id over the name, and never crosses systems', () => {
    const match = matchCompany({ name: 'Emerald City', sourceIds: [{ namespace: 'connectwise:acme', id: '250' }] }, index, none);
    expect(match).toEqual([{ id: '1', name: 'Wonderland', detail: 'connectwise: 250', source: 'source_id' }]);
  });

  it('compares an unrecognised source with every identifier, leaving the choice to the admin', () => {
    expect(matchCompany({ name: 'x', sourceIds: [{ namespace: 'csv:upload', id: '250' }] }, index, none).map((entry) => entry.id)).toEqual(['1', '2']);
  });

  it('falls back to the exact normalized name and lists every candidate', () => {
    expect(matchCompany({ name: ' emerald city', sourceIds: [] }, index, none).map((entry) => [entry.id, entry.source])).toEqual([['2', 'name']]);
    expect(matchCompany({ name: 'Twins', sourceIds: [] }, index, none).map((entry) => entry.id)).toEqual(['3', '4']);
    expect(matchCompany({ name: 'Twin', sourceIds: [] }, index, none)).toEqual([]);
  });

  it('never proposes a company that is already linked', () => {
    expect(matchCompany({ name: 'Twins', sourceIds: [] }, index, new Set(['3'])).map((entry) => entry.id)).toEqual(['4']);
  });

  it('reads identifiers whatever their value type', () => {
    expect(externalIdentifierEntries({ a: ' 1 ', b: 2, c: {}, d: '' })).toEqual([{ key: 'a', id: '1' }, { key: 'b', id: '2' }]);
    expect(externalIdentifierEntries(null)).toEqual([]);
    expect(sourceFamily('ConnectWise-Manage')).toBe('connectwise');
  });
});

it('matches a contact by email only within its linked company', () => {
  const index = indexContacts([
    { id: '1', email: 'Hatter@Tea.test', companyId: 'A', firstName: 'Mad', lastName: 'Hatter' },
    { id: '2', email: 'hatter@tea.test', companyId: 'B' },
  ]);
  expect(matchContact({ email: 'hatter@tea.test ', companyId: 'A' }, index, none)).toEqual([{ id: '1', name: 'Mad Hatter', detail: null, source: 'email' }]);
  expect(matchContact({ email: 'hatter@tea.test', companyId: 'C' }, index, none)).toEqual([]);
  expect(matchContact({ email: null, companyId: 'A' }, index, none)).toEqual([]);
});

it('matches a product by manufacturer number, then internal id', () => {
  const index = indexProducts([{ id: '1', mpn: 'D-1' }, { id: '2', internalProductId: ' D-1' }, { id: '3', mpn: '' }]);
  expect(matchProduct(' D-1 ', index, none).map((entry) => [entry.id, entry.source])).toEqual([['1', 'mpn'], ['2', 'internal_product_id']]);
  expect(matchProduct('', index, none)).toEqual([]);
});
