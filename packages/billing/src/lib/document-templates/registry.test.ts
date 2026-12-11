import { describe, expect, it } from 'vitest';

import { evaluateTemplateAst } from '../invoice-template-ast/evaluator';
import { renderTemplateAstHtmlDocument } from '../invoice-template-ast/server-render';
import {
  DOCUMENT_TYPES,
  getDocumentTypeRegistryEntry,
  getDocumentTypeStandardAst,
  isDocumentType,
} from './registry';

describe('document type registry', () => {
  it('registers sales-order as the first document type', () => {
    expect(DOCUMENT_TYPES).toContain('sales-order');
    expect(isDocumentType('sales-order')).toBe(true);
    expect(isDocumentType('invoice')).toBe(false);
  });

  it('exposes the sales-order standard template + bindings catalog', () => {
    const entry = getDocumentTypeRegistryEntry('sales-order');
    expect(entry.label).toBe('Sales Order');
    expect(entry.standardCodes).toContain(entry.defaultStandardCode);

    const bindings = entry.buildBindings();
    expect(bindings.values).toHaveProperty('orderNumber');
    expect(bindings.collections).toHaveProperty('lineItems');
  });

  it('resolves the registered standard AST for the type', () => {
    const ast = getDocumentTypeStandardAst('sales-order');
    expect(ast.metadata?.templateName).toBe('Standard Sales Order Confirmation');
    // a fresh clone each call (mutating one must not affect the catalog)
    expect(getDocumentTypeStandardAst('sales-order')).not.toBe(ast);
  });

  it('registers packing-slip and pick-list as additional document types', () => {
    expect(DOCUMENT_TYPES).toEqual(expect.arrayContaining(['sales-order', 'packing-slip', 'pick-list']));
    expect(getDocumentTypeRegistryEntry('packing-slip').label).toBe('Packing Slip');
    expect(getDocumentTypeRegistryEntry('pick-list').label).toBe('Pick List');
  });

  it('renders the packing slip and pick list standards against the shared SO sample', async () => {
    for (const [type, marker, absent] of [
      ['packing-slip', 'PACKING SLIP', 'Order Total'],
      ['pick-list', 'PICK LIST', 'Ship To'],
    ] as const) {
      const entry = getDocumentTypeRegistryEntry(type);
      const ast = getDocumentTypeStandardAst(type);
      const evaluation = evaluateTemplateAst(ast, entry.buildSampleViewModel());
      const html = await renderTemplateAstHtmlDocument(ast, evaluation, { title: type });
      expect(html).toContain(marker);
      expect(html).toContain('SO-00042');
      // packing slip / pick list omit prices/customer respectively
      expect(html).not.toContain(absent);
    }
  });

  it('the sample view model renders against the standard template (the preview path)', async () => {
    const entry = getDocumentTypeRegistryEntry('sales-order');
    const sample = entry.buildSampleViewModel();
    const ast = getDocumentTypeStandardAst('sales-order');

    const evaluation = evaluateTemplateAst(ast, sample);
    const html = await renderTemplateAstHtmlDocument(ast, evaluation, { title: 'Preview' });

    expect(html).toContain('ORDER CONFIRMATION');
    expect(html).toContain('SO-00042');
    expect(html).toContain('Acme Corp');
  });

  it('registers ONE generic work-tag label type with a standard template per label class', () => {
    expect(isDocumentType('work-tag')).toBe(true);
    const entry = getDocumentTypeRegistryEntry('work-tag');
    expect(entry.standardCodes).toEqual(
      expect.arrayContaining([
        'standard-ticket-work-tag',
        'standard-asset-label',
        'standard-stock-unit-label',
        'standard-product-label',
        'standard-product-label-code128',
        'standard-product-label-qr',
      ]),
    );
    expect(entry.standardCodes).toContain(entry.defaultStandardCode);
    expect(entry.buildBindings().values).toHaveProperty('recordUrl');
    expect(entry.buildBindings().values).toHaveProperty('productSku');
  });

  // Most labels are designed for a 4 x 2 in thermal label; the two small product labels declare their own
  // size (2.125 x 1 in, a DYMO 1976411 poly label) and the customer worksheets full-sheet paper. Each
  // prints one per page at the size it declares.
  const PRODUCT_SMALL = { width: 2.125, height: 1, unit: 'in' };
  const LABEL_PAGE_SIZES: Record<string, { width: number; height: number; unit: string }> = {
    'standard-product-label-code128': PRODUCT_SMALL,
    'standard-product-label-qr': PRODUCT_SMALL,
    'standard-ticket-customer-worksheet': { width: 8.5, height: 11, unit: 'in' },
    'standard-ticket-customer-worksheet-a4': { width: 210, height: 297, unit: 'mm' },
  };

  it('every label standard template renders a cell against its class sample at the size it declares', async () => {
    const entry = getDocumentTypeRegistryEntry('work-tag');
    for (const code of entry.standardCodes) {
      const ast = entry.getStandardTemplateAstByCode(code)!;
      expect(ast.metadata?.printSettings?.customPageSize).toEqual(
        LABEL_PAGE_SIZES[code] ?? { width: 4, height: 2, unit: 'in' },
      );
      const sample = entry.buildSampleViewModel(ast.metadata?.labelClass as string | undefined) as never;
      const evaluation = evaluateTemplateAst(ast, sample);
      const html = await renderTemplateAstHtmlDocument(ast, evaluation, { locale: 'en' });
      expect(html).toContain('@page');
      expect(html).toContain('<svg');
    }
  });

  it('previews a product template against the product sample, not the ticket tag', () => {
    const entry = getDocumentTypeRegistryEntry('work-tag');
    expect(entry.buildSampleViewModel('product-identity')).toMatchObject({
      labelClass: 'product-identity',
      identifier: 'FTS-00064',
      product: { sku: 'FTS-00064' },
    });
    expect(entry.buildSampleViewModel()).toMatchObject({ labelClass: 'ticket-work-tag' });
  });
});
