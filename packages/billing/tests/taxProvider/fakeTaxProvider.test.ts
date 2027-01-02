import { describe, expect, it } from 'vitest';
import type { TaxProviderDocumentInput } from '../../src/lib/tax-provider/types';
import { createFakeTaxProvider } from '../../src/test-utils/fakeTaxProvider';

const input: TaxProviderDocumentInput = {
  documentCode: 'INV-1',
  currencyCode: 'USD',
  documentDate: '2026-12-30',
  customer: { clientId: 'client-1', name: 'Client' },
  exemption: { isExempt: false, certificateNumber: null, usageCode: null },
  sellerAddress: null,
  customerAddress: null,
  lines: [
    { lineId: 'a', itemId: 'a', amount: 1005, quantity: 1, taxCode: null, isExempt: false, description: null, address: null },
    { lineId: 'b', itemId: 'b', amount: 500, quantity: 2, taxCode: null, isExempt: true, description: null, address: null },
  ],
};
const ref = { documentCode: input.documentCode };
const refundInput = {
  ...input,
  documentCode: 'CN-1',
  originalDocumentCode: 'INV-1',
  taxDate: '2026-11-01',
  taxDateSource: 'original_invoice' as const,
};

function setup() {
  const fake = createFakeTaxProvider();
  return { fake, provider: fake.definition.forTenant('t1') as Awaited<ReturnType<typeof fake.definition.forTenant>> };
}

describe('fake tax provider', () => {
  it('is deterministic, honours exemptions and estimate records nothing', async () => {
    const { fake, provider } = setup();
    const estimate = await provider.estimate(input);
    expect(estimate).toMatchObject({ totalAmount: 1505, taxableAmount: 1005, taxAmount: 101 });
    expect(fake.documents('t1').size).toBe(0);
    await expect(provider.calculate(input)).resolves.toEqual(estimate);
  });

  it('keeps tenants apart', async () => {
    const { fake, provider } = setup();
    await provider.calculate(input);
    expect(fake.documents('t2').size).toBe(0);
    await expect((await fake.definition.forTenant('t2')).commit(ref)).rejects.toMatchObject({ reason: 'not_found' });
  });

  it('repeats calculate, commit, reopen, void and refund safely', async () => {
    const { fake, provider } = setup();
    await provider.calculate(input);
    await provider.calculate(input);
    await provider.commit(ref);
    await provider.commit(ref);
    expect(fake.documents('t1').get('INV-1')?.status).toBe('committed');
    await provider.reopen(ref);
    await provider.reopen(ref);
    expect(fake.documents('t1').get('INV-1')?.status).toBe('calculated');
    await provider.void({ ...ref, reason: 'voided' });
    await provider.void({ ...ref, reason: 'deleted' });
    await provider.void({ documentCode: 'never-sent', reason: 'deleted' });
    await provider.refund(refundInput);
    await expect(provider.refund(refundInput)).resolves.toMatchObject({ taxAmount: -101, totalAmount: -1505 });
    expect([...fake.documents('t1').keys()]).toEqual(['INV-1', 'CN-1']);
    expect(fake.documents('t1').get('INV-1')?.status).toBe('voided');
  });

  it('down: every call is retryable and nothing is done', async () => {
    const { fake, provider } = setup();
    fake.setFault('down');
    for (const call of [
      () => provider.testConnection(),
      () => provider.estimate(input),
      () => provider.calculate(input),
      () => provider.commit(ref),
      () => provider.checkReopen(ref),
      () => provider.reopen(ref),
      () => provider.void({ ...ref, reason: 'voided' }),
      () => provider.refund(refundInput),
    ]) {
      await expect(call()).rejects.toMatchObject({ kind: 'retryable' });
    }
    expect(fake.documents('t1').size).toBe(0);
    fake.setFault(null);
    await expect(provider.calculate(input)).resolves.toBeDefined();
  });

  it.each(['calculate', 'commit', 'reopen', 'void', 'refund'] as const)(
    'lost response on %s: the work is done, and repeating leaves exactly one document',
    async (operation) => {
      const { fake, provider } = setup();
      const calls = {
        calculate: () => provider.calculate(input),
        commit: () => provider.commit(ref),
        reopen: () => provider.reopen(ref),
        void: () => provider.void({ ...ref, reason: 'voided' }),
        refund: () => provider.refund(refundInput),
      };
      if (operation !== 'calculate' && operation !== 'refund') await provider.calculate(input);
      if (operation === 'reopen') await provider.commit(ref);

      fake.setFault('lost_response', { times: 1 });
      await expect(calls[operation]()).rejects.toMatchObject({ kind: 'unknown_outcome' });
      const afterLost = fake.documents('t1');
      expect(afterLost.size).toBe(1);
      expect([...afterLost.values()][0].status).toBe(
        { calculate: 'calculated', commit: 'committed', reopen: 'calculated', void: 'voided', refund: 'committed' }[operation],
      );
      await calls[operation]();
      expect(fake.documents('t1')).toEqual(afterLost);
    },
  );

  it('locked: checkReopen, reopen and void are refused and the document is unchanged', async () => {
    const { fake, provider } = setup();
    await provider.calculate(input);
    await provider.commit(ref);
    fake.setFault('locked');
    for (const call of [
      () => provider.checkReopen(ref),
      () => provider.reopen(ref),
      () => provider.void({ ...ref, reason: 'voided' }),
    ]) {
      await expect(call()).rejects.toMatchObject({ reason: 'locked', kind: 'needs_attention' });
    }
    await expect(provider.commit(ref)).resolves.toBeUndefined();
    expect(fake.documents('t1').get('INV-1')?.status).toBe('committed');
  });

  it('checkReopen is read-only across calculated, committed, voided, missing, and faulted documents', async () => {
    const { fake, provider } = setup();

    // Missing document -> not_found.
    await expect(provider.checkReopen(ref)).rejects.toMatchObject({ reason: 'not_found', kind: 'needs_attention' });

    // Calculated document -> succeeds and remains calculated.
    await provider.calculate(input);
    await expect(provider.checkReopen(ref)).resolves.toBeUndefined();
    expect(fake.documents('t1').get('INV-1')?.status).toBe('calculated');

    // Committed document -> succeeds and remains committed (zero mutation).
    await provider.commit(ref);
    await expect(provider.checkReopen(ref)).resolves.toBeUndefined();
    expect(fake.documents('t1').get('INV-1')?.status).toBe('committed');

    // Locked -> refused as locked, document stays committed.
    fake.setFault('locked', { times: 1 });
    await expect(provider.checkReopen(ref)).rejects.toMatchObject({ reason: 'locked', kind: 'needs_attention' });
    expect(fake.documents('t1').get('INV-1')?.status).toBe('committed');

    // Down and lost_response -> both retryable (non-ambiguous), document stays committed.
    for (const fault of ['down', 'lost_response'] as const) {
      fake.setFault(fault, { times: 1 });
      await expect(provider.checkReopen(ref)).rejects.toMatchObject({ reason: 'unavailable', kind: 'retryable' });
      expect(fake.documents('t1').get('INV-1')?.status).toBe('committed');
    }

    // Voided document -> rejected.
    await provider.void({ ...ref, reason: 'voided' });
    await expect(provider.checkReopen(ref)).rejects.toMatchObject({ reason: 'rejected', kind: 'needs_attention' });
    expect(fake.documents('t1').get('INV-1')?.status).toBe('voided');
  });

  it('uses taxDate (not documentDate) when rateForDate is supplied on refund', async () => {
    const fake = createFakeTaxProvider({
      rateForDate: (date) => (date >= '2026-10-01' ? 10 : 6),
    });
    const provider = await fake.definition.forTenant('t1');
    const sale = await provider.calculate({ ...input, documentDate: '2026-06-15' });
    expect(sale.taxAmount).toBe(60);

    const linked = await provider.refund({
      ...refundInput,
      documentDate: '2026-10-20',
      taxDate: '2026-06-15',
      taxDateSource: 'original_invoice',
    });
    expect(linked.taxAmount).toBe(-60);

    const unlinked = await provider.refund({
      ...refundInput,
      documentCode: 'CN-2',
      documentDate: '2026-10-20',
      taxDate: '2026-10-20',
      taxDateSource: 'credit_note',
      originalDocumentCode: null,
    });
    expect(unlinked.taxAmount).toBe(-101);
  });
});
