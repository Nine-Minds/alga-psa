import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  baseInvoiceSchema,
  createInvoiceSchema,
  updateInvoiceSchema,
} from '../../../lib/api/schemas/invoiceSchemas';
import { INVOICE_UPDATE_FIELDS, LIFECYCLE_OWNED_FIELDS } from '../../../lib/api/schemas/invoiceUpdateFields';

describe('invoice update field classification', () => {
  const createKeys = Object.keys(createInvoiceSchema.shape);
  const baseKeys = Object.keys(baseInvoiceSchema.shape);

  // Payment totals are named by callers but are not on the schema. They are
  // classified so a create or update that sends them is refused, not stripped.
  const refusedOffSchema: readonly string[] = ['tenant', 'total_paid', 'amount_paid'];

  it('every lifecycle-owned field exists on the invoice schema (or is refused by name)', () => {
    for (const field of LIFECYCLE_OWNED_FIELDS) {
      expect(
        refusedOffSchema.includes(field) || createKeys.includes(field) || baseKeys.includes(field),
        field,
      ).toBe(true);
    }
  });

  it('allowlist and lifecycle lists are disjoint and together cover every create-schema key', () => {
    const allowed: readonly string[] = INVOICE_UPDATE_FIELDS;
    const lifecycle: readonly string[] = LIFECYCLE_OWNED_FIELDS;
    expect(allowed.filter((f) => lifecycle.includes(f))).toEqual([]);
    const unclassified = [...createKeys, ...baseKeys].filter(
      (k) => !allowed.includes(k) && !lifecycle.includes(k),
    );
    expect(unclassified).toEqual([]);
  });

  it('updateInvoiceSchema accepts exactly the allowlist', () => {
    expect(Object.keys(updateInvoiceSchema.shape).sort()).toEqual([...INVOICE_UPDATE_FIELDS].sort());
  });

  it('published OpenAPI InvoiceUpdateBody lists exactly the allowlist and is closed', () => {
    const spec = JSON.parse(
      readFileSync(path.resolve(__dirname, '../../../../../sdk/docs/openapi/alga-openapi.ce.json'), 'utf8'),
    );
    const body = spec.components.schemas.InvoiceUpdateBody;
    expect(Object.keys(body.properties).sort()).toEqual([...INVOICE_UPDATE_FIELDS].sort());
    expect(body.additionalProperties).toBe(false);
  });
});
