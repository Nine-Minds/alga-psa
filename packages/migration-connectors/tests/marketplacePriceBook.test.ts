import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AmpSqliteReader } from '@alga-psa/migration-sdk';
import {
  convertPriceBookSpreadsheet,
  describePriceBookMonetaryDestinations,
  extractMarketplacePriceBookRows,
  extractMarketplaceRowsFromSpreadsheet,
  inferPriceBookMapping,
  inspectSpreadsheet,
  isPriceBookTarget,
} from '../src/csv/index';

let workDir: string;
beforeAll(async () => {
  workDir = await mkdtemp(join(tmpdir(), 'amp-marketplace-pricebook-test-'));
});
afterAll(async () => {
  await rm(workDir, { recursive: true, force: true });
});

async function writeCsv(text: string): Promise<string> {
  const path = join(workDir, `${Math.random().toString(36).slice(2)}.csv`);
  await writeFile(path, text, 'utf8');
  return path;
}

describe('marketplace extended price book CSV mapping & extraction (F033, T017)', () => {
  it('preserves legacy inference when includeMarketplace is false/omitted', async () => {
    const path = await writeCsv('SKU,Name,Buy Price,MSRP,Sell Price,Currency\nM365-BP,M365 Business Premium,18.50,22.00,24.00,CAD\n');
    const legacy = await inferPriceBookMapping(path);
    expect(legacy).toEqual({
      SKU: 'sku',
      Name: 'name',
      'Buy Price': 'cost',
      MSRP: 'price',
      'Sell Price': 'price',
      Currency: 'currency',
    });
    expect(isPriceBookTarget('wholesale_cost')).toBe(false);
    expect(isPriceBookTarget('suggested_retail')).toBe(false);
    expect(isPriceBookTarget('wholesale_cost', { includeMarketplace: true })).toBe(true);
    expect(isPriceBookTarget('suggested_retail', { includeMarketplace: true })).toBe(true);
  });

  it('distinguishes wholesale buy cost, suggested retail (MSRP reference-only), and MSP sell price when includeMarketplace is true', async () => {
    const path = await writeCsv(
      [
        'SKU,Name,Vendor,Offer Code,Commitment Term,Billing Term,Unit,Wholesale Cost,MSRP,MSP Sell Price,Currency,Effective Date',
        'M365-BP,Microsoft 365 Business Premium,Pax8,PAX8-M365-BP-ANN,annual,monthly,seat,18.50,22.00,25.00,CAD,2026-07-01',
      ].join('\n') + '\n'
    );

    const inspection = await inspectSpreadsheet(path, { includeMarketplace: true });
    expect(inspection.mapping).toEqual({
      SKU: 'sku',
      Name: 'name',
      Vendor: 'supplier_vendor',
      'Offer Code': 'supplier_offer_code',
      'Commitment Term': 'commitment_term',
      'Billing Term': 'billing_term',
      Unit: 'unit_of_measure',
      'Wholesale Cost': 'wholesale_cost',
      MSRP: 'suggested_retail',
      'MSP Sell Price': 'price',
      Currency: 'currency',
      'Effective Date': 'cost_effective_date',
    });

    const destinations = describePriceBookMonetaryDestinations(inspection.mapping);
    expect(destinations).toEqual([
      {
        header: 'Wholesale Cost',
        target: 'wholesale_cost',
        destinationKind: 'wholesale_cost',
        currencyCode: null,
        writesToCatalogSellPrice: false,
        writesToSupplierOfferCost: true,
      },
      {
        header: 'MSRP',
        target: 'suggested_retail',
        destinationKind: 'suggested_retail_reference',
        currencyCode: null,
        writesToCatalogSellPrice: false,
        writesToSupplierOfferCost: false,
      },
      {
        header: 'MSP Sell Price',
        target: 'price',
        destinationKind: 'catalog_sell_price',
        currencyCode: null,
        writesToCatalogSellPrice: true,
        writesToSupplierOfferCost: false,
      },
    ]);

    const extracted = await extractMarketplaceRowsFromSpreadsheet(path, inspection.mapping, {
      defaultCurrency: 'CAD',
      defaultEffectiveDate: '2026-06-01',
    });
    expect(extracted.rows).toHaveLength(1);
    expect(extracted.rows[0]).toMatchObject({
      sourceRow: 1,
      sku: 'M365-BP',
      name: 'Microsoft 365 Business Premium',
      vendorName: 'Pax8',
      offerCode: 'PAX8-M365-BP-ANN',
      commitmentTerm: 'annual',
      billingTerm: 'monthly',
      unitOfMeasure: 'seat',
      effectiveDate: '2026-07-01',
      wholesaleCost: '18.500000',
      wholesaleCurrency: 'CAD',
      wholesaleCostError: null,
      suggestedRetail: '22.000000',
      suggestedRetailCurrency: 'CAD',
      sellPrices: [{ header: 'MSP Sell Price', currency: 'CAD', amountText: '25.00', error: null }],
    });
  });

  it('never writes suggested retail (MSRP) to AMP catalog_prices as an MSP sell price', async () => {
    const csv = [
      'SKU,Name,Wholesale Cost,MSRP,Currency',
      'M365-BP,Microsoft 365 Business Premium,18.50,22.00,EUR',
    ].join('\n') + '\n';
    const path = await writeCsv(csv);
    const mapping = await inferPriceBookMapping(path, { includeMarketplace: true });
    expect(mapping.MSRP).toBe('suggested_retail');
    expect(mapping['Wholesale Cost']).toBe('wholesale_cost');

    const outputPath = join(workDir, 'msrp-never-published.amp');
    const converted = await convertPriceBookSpreadsheet(
      {
        outputPath,
        namespace: 'csv:test-msrp',
        sourceSystem: 'csv-upload',
        defaultCurrency: 'EUR',
        path,
        mapping,
        includeMarketplace: true,
      },
      workDir
    );
    expect(converted.valid).toBe(true);

    const reader = new AmpSqliteReader(outputPath);
    try {
      const prices = reader.allRows('catalog_prices');
      expect(prices).toHaveLength(1);
      // No sell price column was mapped; MSRP must NOT become rate_minor!
      expect(prices[0].rate_minor).toBeNull();
      expect(JSON.parse(String(prices[0].extension_json))).toEqual({ __price_error: 'price_missing' });
    } finally {
      reader.close();
    }
  });

  it('flags negative or invalid wholesale cost cells without float drift', () => {
    const extraction = extractMarketplacePriceBookRows(
      {
        headers: ['SKU', 'Name', 'Wholesale Cost', 'Currency'],
        rows: [
          { SKU: 'P1', Name: 'Good', 'Wholesale Cost': '12.345678', Currency: 'CAD' },
          { SKU: 'P2', Name: 'Neg', 'Wholesale Cost': '-5.00', Currency: 'CAD' },
          { SKU: 'P3', Name: 'Bad', 'Wholesale Cost': 'abc', Currency: 'CAD' },
        ],
      },
      { SKU: 'sku', Name: 'name', 'Wholesale Cost': 'wholesale_cost', Currency: 'currency' }
    );
    expect(extraction.rows[0].wholesaleCost).toBe('12.345678');
    expect(extraction.rows[0].wholesaleCostError).toBeNull();
    expect(extraction.rows[1].wholesaleCost).toBeNull();
    expect(extraction.rows[1].wholesaleCostError).toBe('negative');
    expect(extraction.rows[2].wholesaleCost).toBeNull();
    expect(extraction.rows[2].wholesaleCostError).toBe('invalid');
  });
});
