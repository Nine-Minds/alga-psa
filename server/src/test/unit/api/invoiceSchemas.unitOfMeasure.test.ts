import { describe, expect, it } from 'vitest';
import {
  createInvoiceItemSchema,
  createInvoiceSchema,
  updateInvoiceSchema,
} from '../../../lib/api/schemas/invoiceSchemas';

const baseItem = {
  description: 'Microsoft 365 Business Premium',
  quantity: 5,
  unit_price: 2200,
  tax_amount: 0,
  rate: 2200,
};

describe('invoice item unit_code and unit_label schema validation', () => {
  it('preserves valid unit_code and unit_label on createInvoiceItemSchema, createInvoiceSchema, and updateInvoiceSchema', () => {
    const parsedItem = createInvoiceItemSchema.parse({
      ...baseItem,
      unit_code: 'C62',
      unit_label: 'License',
    });
    expect(parsedItem.unit_code).toBe('C62');
    expect(parsedItem.unit_label).toBe('License');

    const parsedCreate = createInvoiceSchema.parse({
      client_id: '11111111-1111-4111-8111-111111111111',
      invoice_date: '2026-03-01',
      due_date: '2026-03-31',
      items: [
        { ...baseItem, unit_label: 'License' },
        { ...baseItem, unit_code: 'HUR', unit_label: 'Hour' },
      ],
    });
    expect(parsedCreate.items[0].unit_label).toBe('License');
    expect(parsedCreate.items[0].unit_code).toBeUndefined();
    expect(parsedCreate.items[1].unit_code).toBe('HUR');
    expect(parsedCreate.items[1].unit_label).toBe('Hour');

    const parsedUpdate = updateInvoiceSchema.parse({
      items: [
        { ...baseItem, unit_code: 'C62', unit_label: '  License  ' },
        { ...baseItem, unit_code: null, unit_label: null },
      ],
    });
    expect(parsedUpdate.items[0].unit_code).toBe('C62');
    expect(parsedUpdate.items[0].unit_label).toBe('License');
    expect(parsedUpdate.items[1].unit_code).toBeNull();
    expect(parsedUpdate.items[1].unit_label).toBeNull();
  });

  it('rejects unknown UN/CEFACT unit_code values on create and update', () => {
    const invalidCreate = createInvoiceSchema.safeParse({
      client_id: '11111111-1111-4111-8111-111111111111',
      invoice_date: '2026-03-01',
      due_date: '2026-03-31',
      items: [{ ...baseItem, unit_code: 'NOT_A_CODE', unit_label: 'License' }],
    });
    expect(invalidCreate.success).toBe(false);

    const invalidUpdate = updateInvoiceSchema.safeParse({
      items: [{ ...baseItem, unit_code: 'BOGUS' }],
    });
    expect(invalidUpdate.success).toBe(false);
  });
});
