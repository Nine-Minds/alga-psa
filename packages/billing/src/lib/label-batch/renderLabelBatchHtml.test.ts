import { describe, expect, it } from 'vitest';
import { recordUrl, type LabelViewModel } from '@alga-psa/types';

import { LabelRenderError, renderLabelBatchHtml, type LabelPrintItem } from './renderLabelBatchHtml';
import {
  STANDARD_LABEL_ASSET_CODE,
  STANDARD_LABEL_ASSET_CODE128_CODE,
  STANDARD_LABEL_PRODUCT_CODE128_CODE,
  STANDARD_LABEL_PRODUCT_QR_CODE,
  getStandardLabelTemplateAstByCode,
} from '../label-template-ast/standardTemplates';

const BASE = 'https://psa.example.com';
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const RMM_TAG = 'levelio:Z2lkOi8vbGV2ZWwvRGV2aWNlLzkwMDE'; // 39 chars, over the ~29-char Code 128 limit

const asset = (n: number, tag: string, templateCode = STANDARD_LABEL_ASSET_CODE128_CODE): LabelPrintItem => ({
  templateCode,
  viewModel: {
    labelClass: 'asset-identity',
    entityType: 'asset',
    recordId: uuid(n),
    url: recordUrl('asset', uuid(n), BASE),
    identifier: tag,
    code128Value: tag,
    title: `Laptop ${n}`,
    clientName: 'Emerald City Dental',
    detail: null,
    secondaryIdentifier: null,
    serialSuffix: null,
  } satisfies LabelViewModel,
});

const ONE_PER_PAGE = { kind: 'one-per-page', pageSize: { width: 4, height: 2, unit: 'in' } } as const;

async function failureOf(items: LabelPrintItem[]): Promise<LabelRenderError> {
  try {
    await renderLabelBatchHtml(items, ONE_PER_PAGE);
  } catch (error) {
    if (error instanceof LabelRenderError) return error;
    throw error;
  }
  throw new Error('expected the batch to be refused');
}

describe('renderLabelBatchHtml failures', () => {
  it('names EVERY record a Code 128 batch cannot print, with the QR-only template as the way out', async () => {
    const error = await failureOf([asset(1, RMM_TAG), asset(2, 'WL-WS-001'), asset(3, `${RMM_TAG}X`)]);
    expect(error.failures.map((f) => [f.index, f.recordId, f.identifier])).toEqual([
      [0, uuid(1), RMM_TAG],
      [2, uuid(3), `${RMM_TAG}X`],
    ]);
    for (const failure of error.failures) {
      expect(failure.templateCode).toBe(STANDARD_LABEL_ASSET_CODE128_CODE);
      expect(failure.suggestedTemplateCode).toBe(STANDARD_LABEL_ASSET_CODE);
      expect(failure.message).toMatch(/below the 0\.25 mm minimum/);
    }
    expect(error.message).toMatch(/^2 of 3 labels cannot be printed, so none were\./);
    expect(error.message).toContain(RMM_TAG);
    expect(error.message).toMatch(/Print them with standard-asset-label instead\.$/);
  });

  it('the suggested QR-only template prints the same records', async () => {
    const { html } = await renderLabelBatchHtml(
      [asset(1, RMM_TAG, STANDARD_LABEL_ASSET_CODE), asset(3, `${RMM_TAG}X`, STANDARD_LABEL_ASSET_CODE)],
      ONE_PER_PAGE
    );
    expect(html).toContain(RMM_TAG);
  });

  it('does not suggest another template when switching would not help', async () => {
    const item = asset(1, 'WL-WS-001');
    const error = await failureOf([{ ...item, viewModel: { ...item.viewModel, url: `${item.viewModel.url}?token=x` } }]);
    expect(error.failures).toHaveLength(1);
    expect(error.failures[0].suggestedTemplateCode).toBeUndefined();
    expect(error.message).toMatch(/canonical record URL/);
  });
});

const LONG_SKU = 'FTS-NETWORK-ACCESSPOINT-0000064-REV-B';
/** 13 characters: one over what the 48 mm bars of the 2.125 x 1 in label hold at the minimum module. */
const OVER_LENGTH_SKU = 'FTS-UNIFI-6AP';

/**
 * Printed module size of the one Code 128 symbol on the page, from the SVG the prepass emitted
 * (`viewBox` is the module count, quiet zone included; `width` is the printed millimetres).
 */
const code128ModuleMm = (html: string): number => {
  const svg = /viewBox="0 0 (\d+(?:\.\d+)?) [\d.]+" width="([\d.]+)mm"/.exec(html);
  if (!svg) throw new Error('no barcode SVG in the page');
  return Number(svg[2]) / Number(svg[1]);
};

const product = (
  n: number,
  sku: string | null,
  templateCode = STANDARD_LABEL_PRODUCT_CODE128_CODE
): LabelPrintItem => ({
  templateCode,
  viewModel: {
    labelClass: 'product-identity',
    entityType: 'product',
    recordId: uuid(n),
    url: recordUrl('product', uuid(n), BASE),
    identifier: sku ?? `Product ${n}`,
    code128Value: sku,
    title: `UniFi ${n}`,
    clientName: null,
    detail: 'Ubiquiti',
    secondaryIdentifier: null,
    serialSuffix: null,
    product: {
      sku, manufacturerBarcode: null, manufacturer: 'Ubiquiti', vendor: null, categoryLabel: null,
      unitOfMeasure: null, priceLine: null, storageLocation: null, forLine: null,
    },
  } satisfies LabelViewModel,
});

describe('renderLabelBatchHtml: product labels', () => {
  it('reports a product with no SKU per record, with the QR template as the way out', async () => {
    const error = await failureOf([product(1, 'FTS-00064'), product(2, null)]);
    expect(error.failures.map((f) => [f.index, f.identifier])).toEqual([[1, 'Product 2']]);
    expect(error.failures[0].templateCode).toBe(STANDARD_LABEL_PRODUCT_CODE128_CODE);
    expect(error.failures[0].suggestedTemplateCode).toBe(STANDARD_LABEL_PRODUCT_QR_CODE);
  });

  it("prints the ticket's own SKU on the 2.125 x 1 in bars, above the minimum module", async () => {
    const { html } = await renderLabelBatchHtml([product(10, 'FTS-00064')], ONE_PER_PAGE);
    expect(html).toContain('FTS-00064');
    expect(code128ModuleMm(html)).toBeGreaterThanOrEqual(0.25);
  });

  it('refuses an SKU too long for the 2.125 x 1 in bars and prints it on the QR label instead', async () => {
    for (const sku of [OVER_LENGTH_SKU, LONG_SKU]) {
      const error = await failureOf([product(3, sku)]);
      expect(error.failures[0].suggestedTemplateCode).toBe(STANDARD_LABEL_PRODUCT_QR_CODE);
      expect(error.failures[0].message).toMatch(/below the 0\.25 mm minimum/);
      const { html } = await renderLabelBatchHtml([product(3, sku, STANDARD_LABEL_PRODUCT_QR_CODE)], ONE_PER_PAGE);
      expect(html).toContain(sku);
    }
  });

  it('lets a product QR carry the SKU, and refuses other content on every class', async () => {
    // A tenant clone that scans by SKU instead of by link: allowed for product-identity only.
    const skuQr = getStandardLabelTemplateAstByCode(STANDARD_LABEL_PRODUCT_QR_CODE)!;
    const code = (skuQr.layout as any).children[0].children[1].children[0];
    expect(code.symbology).toBe('qr');
    code.value = { type: 'binding', bindingId: 'productSku' };
    const ok = await renderLabelBatchHtml(
      [{ ...product(4, 'FTS-00064'), templateCode: 'custom-sku-qr', templateAst: skuQr }],
      ONE_PER_PAGE
    );
    expect(ok.html).toContain('FTS-00064');

    // Anything else, on any class: the client name on an asset tag is readable text, not QR content.
    const assetAst = getStandardLabelTemplateAstByCode(STANDARD_LABEL_ASSET_CODE)!;
    (assetAst.layout as any).children[0].children[1].children[1].value = { type: 'binding', bindingId: 'clientName' };
    const refusedBinding = await failureOf([
      { ...asset(5, 'WL-WS-001'), templateCode: 'custom-asset-client-qr', templateAst: assetAst },
    ]);
    expect(refusedBinding.failures[0].message).toMatch(/may only encode the record link;/);

    // A literal is refused on every class, products included (the SKU is the only relaxation).
    const literalAst = getStandardLabelTemplateAstByCode(STANDARD_LABEL_PRODUCT_QR_CODE)!;
    (literalAst.layout as any).children[0].children[1].children[0].value = { type: 'literal', value: 'secret' };
    const refusedLiteral = await failureOf([
      { ...product(6, 'FTS-00064'), templateCode: 'custom-literal-qr', templateAst: literalAst },
    ]);
    expect(refusedLiteral.failures[0].message).toMatch(/record link or the product's SKU/);
  });

  it('prints a QR the designer authored as a path, the way it did before the allowlist', async () => {
    // The designer exports a barcode Value of `{{label.recordUrl}}` as a path, not as a binding: what
    // matters is that the code comes out as the canonical record URL.
    const pathQr = getStandardLabelTemplateAstByCode(STANDARD_LABEL_PRODUCT_QR_CODE)!;
    (pathQr.layout as any).children[0].children[1].children[0].value = { type: 'path', path: 'url' };
    const printed = await renderLabelBatchHtml(
      [{ ...product(7, 'FTS-00064'), templateCode: 'custom-path-qr', templateAst: pathQr }],
      ONE_PER_PAGE
    );
    expect(printed.html).toContain('<svg');

    const assetPathQr = getStandardLabelTemplateAstByCode(STANDARD_LABEL_ASSET_CODE)!;
    (assetPathQr.layout as any).children[0].children[1].children[1].value = { type: 'path', path: 'url' };
    const assetPrinted = await renderLabelBatchHtml(
      [{ ...asset(8, 'WL-WS-001'), templateCode: 'custom-asset-path-qr', templateAst: assetPathQr }],
      ONE_PER_PAGE
    );
    expect(assetPrinted.html).toContain('<svg');
  });
});
