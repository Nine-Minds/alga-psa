import Ajv2020 from 'ajv/dist/2020';
import { describe, expect, it } from 'vitest';
import { buildClientCadenceDueSelectionInput } from '@alga-psa/shared/billingClients/recurringRunExecutionIdentity';
import { ApiOpenApiRegistry } from '../../../lib/api/openapi/registry';
import { registerFinancialInvoiceRoutes } from '../../../lib/api/openapi/routes/financialInvoices';
import {
  generateInvoiceSchema,
  invoicePreviewRequestSchema,
  recurringDueSelectionInputSchema,
} from '../../../lib/api/schemas/invoiceSchemas';

/** The published selector body once lacked fields the endpoint requires, so no documented request could succeed. */
describe('InvoiceSelectorBody OpenAPI', () => {
  const registry = new ApiOpenApiRegistry();
  registerFinancialInvoiceRoutes(registry);
  const document = registry.buildDocument({ title: 'Invoices', version: '1.0.0', edition: 'ce' });
  const body = document.components?.schemas?.InvoiceSelectorBody as any;

  const selector = buildClientCadenceDueSelectionInput({
    clientId: '11111111-1111-4111-8111-111111111111', scheduleKey: 'client-schedule', periodKey: '2026-09',
    windowStart: '2026-09-01', windowEnd: '2026-10-01',
  });

  it('is the request body of preview and generate', () => {
    for (const path of ['/api/v1/invoices/preview', '/api/v1/invoices/generate']) {
      expect(document.paths?.[path]?.post?.requestBody).toMatchObject({
        content: { 'application/json': { schema: { $ref: '#/components/schemas/InvoiceSelectorBody' } } },
      });
    }
  });

  it('publishes exactly the fields the endpoint reads, at every level', () => {
    const inputKeys = Object.keys(recurringDueSelectionInputSchema.shape).sort();
    const windowKeys = Object.keys(recurringDueSelectionInputSchema.shape.executionWindow.shape).sort();
    expect(windowKeys).toEqual(expect.arrayContaining(['periodKey', 'scheduleKey']));
    expect(Object.keys(body.properties).sort()).toEqual(['selector_input', 'selector_inputs']);
    for (const published of [body.properties.selector_input, body.properties.selector_inputs.items]) {
      expect(Object.keys(published.properties).sort()).toEqual(inputKeys);
      expect(Object.keys(published.properties.executionWindow.properties).sort()).toEqual(windowKeys);
    }
  });

  it('reaches the verdict of the endpoint on sample bodies', () => {
    const published = new Ajv2020({ strict: false, validateFormats: false }).compile(body);
    const { executionWindow: _window, ...withoutWindow } = selector;
    for (const [sample, valid] of [
      [{ selector_input: selector }, true],
      [{ selector_inputs: [selector, selector] }, true],
      [{ selector_inputs: [] }, false],
      [{ selector_input: withoutWindow }, false],
      [{ selector_input: { ...selector, windowStart: 'March' } }, false],
      [{ selector_input: { ...selector, executionWindow: { ...selector.executionWindow, kind: 'billing_cycle_window' } } }, false],
      [{ selector_input: selector, billing_cycle_id: selector.clientId }, false],
    ] as const) {
      expect(published(sample)).toBe(valid);
      expect(generateInvoiceSchema.safeParse(sample).success).toBe(valid);
    }
  });

  it('names in its text the fields a client cadence window needs, and the endpoint enforces them', () => {
    for (const field of ['scheduleKey', 'periodKey'] as const) {
      expect(body.properties.selector_input.properties.executionWindow.properties[field].description)
        .toContain('Required when kind is client_cadence_window');
      const incomplete = structuredClone(selector);
      delete (incomplete.executionWindow as any)[field];
      expect(generateInvoiceSchema.safeParse({ selector_inputs: [selector, incomplete] }).success).toBe(false);
    }
  });

  it('takes exactly one of the two forms and nothing else', () => {
    expect(body.additionalProperties).toBe(false);
    for (const schema of [generateInvoiceSchema, invoicePreviewRequestSchema]) {
      expect(schema.parse({ selector_input: selector })).toEqual({ selector_input: selector });
      expect(schema.parse({ selector_inputs: [selector] })).toEqual({ selector_inputs: [selector] });
      for (const refused of [
        {}, { selector_input: selector, selector_inputs: [selector] }, { selector_inputs: [] },
        { selector_input: selector, client_id: selector.clientId },
      ]) {
        expect(schema.safeParse(refused).success).toBe(false);
      }
    }
  });
});
