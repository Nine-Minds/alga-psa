import { describe, expect, it } from 'vitest';
import {
  createInvoiceSchema,
  updateInvoiceSchema,
  invoiceResponseSchema,
  manualInvoiceRequestSchema,
} from '../../../lib/api/schemas/invoiceSchemas';

const baseInvoice = {
  client_id: '11111111-1111-4111-8111-111111111111',
  invoice_date: '2026-08-06',
  due_date: '2026-09-05',
  status: 'draft',
};

describe('invoice payment_method / billing_profile_id schema', () => {
  it('keeps payment_method through create and update parsing', () => {
    const created = createInvoiceSchema.parse({ ...baseInvoice, payment_method: 'credit_card' });
    expect(created.payment_method).toBe('credit_card');
    expect(updateInvoiceSchema.parse({ payment_method: 'bank_transfer' }).payment_method).toBe('bank_transfer');
    expect(updateInvoiceSchema.parse({ payment_method: null }).payment_method).toBeNull();
  });

  it('keeps payment_method on the response schema', () => {
    const shape = invoiceResponseSchema.shape as Record<string, unknown>;
    expect(shape).toHaveProperty('payment_method');
    expect(shape).toHaveProperty('billing_profile_id');
  });

  it('stays optional so existing callers are unaffected', () => {
    expect(createInvoiceSchema.safeParse(baseInvoice).success).toBe(true);
    expect(updateInvoiceSchema.safeParse({ payment_method: 'cash' }).success).toBe(false);
    expect(updateInvoiceSchema.safeParse({ payment_method: 'check' }).success).toBe(true);
  });

  it('rejects lifecycle, identity, monetary and unknown keys on update (strict allowlist)', () => {
    const uuid = '11111111-1111-4111-8111-111111111111';
    for (const body of [
      { status: 'sent' },
      { status: 'paid' },
      { total_amount: 0 },
      { client_id: uuid },
      { tenant: uuid },
      { not_a_column: 1 },
    ]) {
      const result = updateInvoiceSchema.safeParse(body);
      expect(result.success, JSON.stringify(body)).toBe(false);
      if (!result.success) {
        expect(result.error.issues[0].code).toBe('unrecognized_keys');
        expect(JSON.stringify(result.error.issues)).toContain(Object.keys(body)[0]);
      }
    }
  });

  it('accepts the editable allowlist', () => {
    const uuid = '11111111-1111-4111-8111-111111111111';
    expect(updateInvoiceSchema.safeParse({ payment_method: 'bank_transfer' }).success).toBe(true);
    expect(updateInvoiceSchema.safeParse({ billing_profile_id: uuid }).success).toBe(true);
    expect(updateInvoiceSchema.safeParse({ due_date: '2026-06-30' }).success).toBe(true);
    expect(updateInvoiceSchema.safeParse({ tax_source: 'pending_external' }).success).toBe(true);
  });

  it('rejects values outside the preferred-method enum', () => {
    expect(createInvoiceSchema.safeParse({ ...baseInvoice, payment_method: 'bitcoin' }).success).toBe(false);
    expect(updateInvoiceSchema.safeParse({ payment_method: 'cash' }).success).toBe(false);
  });

  it('rejects a non-uuid billing_profile_id', () => {
    expect(createInvoiceSchema.safeParse({ ...baseInvoice, billing_profile_id: 'nope' }).success).toBe(false);
  });
});

describe('manualInvoiceRequestSchema billingProfileId validation', () => {
  const baseManualRequest = {
    clientId: '11111111-1111-4111-8111-111111111111',
    items: [
      {
        service_id: '22222222-2222-4222-8222-222222222222',
        quantity: 1,
        description: 'Manual work',
        rate: 5000,
      },
    ],
  };

  it('treats billingProfileId as optional', () => {
    const parsed = manualInvoiceRequestSchema.safeParse(baseManualRequest);
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.billingProfileId).toBeUndefined();
    }
  });

  it('accepts a valid UUID billingProfileId', () => {
    const billingProfileId = '33333333-3333-4333-8333-333333333333';
    const parsed = manualInvoiceRequestSchema.safeParse({
      ...baseManualRequest,
      billingProfileId,
    });
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.billingProfileId).toBe(billingProfileId);
    }
  });

  it('rejects a malformed/non-UUID billingProfileId', () => {
    expect(
      manualInvoiceRequestSchema.safeParse({
        ...baseManualRequest,
        billingProfileId: 'not-a-uuid',
      }).success,
    ).toBe(false);
  });
});
