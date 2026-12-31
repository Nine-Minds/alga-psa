// @vitest-environment jsdom
import React from 'react';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { CurrencyFormatProvider } from '@alga-psa/ui/lib/currency/useCurrencyFormat';
import { getErrorMessage, isActionMessageError } from '@alga-psa/ui/lib/errorHandling';
import MarketplacePriceBookPreviewPanel, {
  MarketplaceMonetaryDestinationsBanner,
} from '@ee/components/marketplace/MarketplacePriceBookPreviewPanel';
import * as ceSpreadsheetStub from '@alga-psa/ee-stubs/lib/integrations/marketplace/spreadsheetImportService';
import * as ceCatalogActionsStub from '@alga-psa/ee-stubs/lib/actions/marketplace/marketplaceCatalogActions';
import * as ceClientActionsStub from '@alga-psa/ee-stubs/lib/actions/marketplace/marketplaceClientAndContractActions';
import CePricingPoliciesStub from '@alga-psa/ee-stubs/components/marketplace/MarketplacePricingPoliciesPanel';
import CeProductMarketplaceStub from '@alga-psa/ee-stubs/components/marketplace/ProductMarketplacePanel';
import CePriceBookPreviewStub, {
  MarketplaceMonetaryDestinationsBanner as CeDestBannerStub,
} from '@alga-psa/ee-stubs/components/marketplace/MarketplacePriceBookPreviewPanel';
import CeClientAllocationsStub from '@alga-psa/ee-stubs/components/marketplace/ClientMarketplaceAllocationsPanel';
import CeContractItemStub from '@alga-psa/ee-stubs/components/marketplace/ContractItemMarketplacePanel';

const UUID_REGEX = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('S17 UI components: monetary destinations, non-USD currency, and zero raw UUIDs', () => {
  it('renders labelled destinations for wholesale, suggested retail (MSRP reference-only), and MSP sell price without hardcoding USD or leaking UUIDs', () => {
    const preview = {
      monetaryDestinations: [
        {
          header: 'Wholesale Cost',
          target: 'wholesale_cost',
          destinationKind: 'wholesale_cost' as const,
          currencyCode: null,
          writesToCatalogSellPrice: false,
          writesToSupplierOfferCost: true,
        },
        {
          header: 'MSRP',
          target: 'suggested_retail',
          destinationKind: 'suggested_retail_reference' as const,
          currencyCode: null,
          writesToCatalogSellPrice: false,
          writesToSupplierOfferCost: false,
        },
        {
          header: 'MSP Sell Price',
          target: 'price:CAD',
          destinationKind: 'catalog_sell_price' as const,
          currencyCode: 'CAD',
          writesToCatalogSellPrice: true,
          writesToSupplierOfferCost: false,
        },
      ],
      rows: [
        {
          sourceRow: 1,
          matchStatus: 'matched' as const,
          productName: 'Microsoft 365 Business Premium',
          productSku: 'M365-BP',
          vendorName: 'Pax8',
          offerCode: 'PAX8-M365-BP',
          offerName: 'M365 Business Premium (Annual)',
          billingTerm: 'monthly',
          commitmentTerm: 'annual',
          unitOfMeasure: 'seat',
          effectiveDate: '2026-07-01',
          wholesaleCost: '18.500000',
          wholesaleCurrency: 'CAD',
          suggestedRetail: '22.000000',
          suggestedRetailCurrency: 'CAD',
          sellPrices: [
            {
              header: 'MSP Sell Price',
              currency: 'CAD',
              amountText: '25.00',
              minorUnits: 2500,
              error: null,
            },
          ],
          existingOfferAuthorityPolicy: null,
          selectedAuthorityPolicy: null,
          competingSources: ['csv_import' as const, 'provider_api' as const],
          requiresAuthorityChoice: true,
          validationError: null,
        },
      ],
      summary: {
        totalRows: 1,
        wholesaleRows: 1,
        matchedProducts: 1,
        unmatchedProducts: 0,
        ambiguousProducts: 0,
        authorityConflicts: 1,
        invalidRows: 0,
      },
      hasUnresolvedAuthorityConflicts: true,
      previewToken: 'sha256:test',
    };

    const { container } = render(
      <CurrencyFormatProvider currencyCode="CAD" locale="en">
        <MarketplacePriceBookPreviewPanel
          preview={preview}
          onSelectDefaultAuthority={vi.fn()}
          onSelectRowAuthority={vi.fn()}
        />
      </CurrencyFormatProvider>
    );

    const text = container.textContent ?? '';
    expect(text).toContain('Monetary column destinations');
    expect(text).toContain('Wholesale cost → Supplier offer dated cost');
    expect(text).toContain('Suggested retail (MSRP) → Reference only');
    expect(text).toContain('MSP sell price (CAD) → Catalogue price book');
    expect(text).toContain('Microsoft 365 Business Premium');
    expect(text).toContain('Pax8');
    expect(text).toContain('18.50');
    expect(text).toContain('22.00');
    expect(text).toContain('25.00');
    expect(text).not.toContain('USD');
    expect(text).not.toMatch(UUID_REGEX);
    expect(screen.getByText(/share a supplier offer identity/i)).toBeTruthy();
  });

  it('MarketplaceMonetaryDestinationsBanner returns null when destinations list is empty', () => {
    const { container } = render(<MarketplaceMonetaryDestinationsBanner destinations={[]} />);
    expect(container.innerHTML).toBe('');
  });
});

describe('S17 CE boundary & inert stubs', () => {
  it('all CE component stubs return null', () => {
    expect(CePricingPoliciesStub()).toBeNull();
    expect(CeProductMarketplaceStub({ serviceId: 'svc-1' })).toBeNull();
    expect(CePriceBookPreviewStub({ preview: {} as never })).toBeNull();
    expect(CeDestBannerStub({ destinations: [] })).toBeNull();
    expect(CeClientAllocationsStub({ clientId: 'client-1' })).toBeNull();
    expect(
      CeContractItemStub({
        clientContractId: 'cc-1',
        contractLineId: 'line-1',
        serviceId: 'svc-1',
      })
    ).toBeNull();
  });

  it('CE action & spreadsheet service stubs fail closed with edition_unavailable / action error', async () => {
    await expect(
      ceSpreadsheetStub.previewMarketplaceSpreadsheetImport({} as never, 't1', {} as never)
    ).rejects.toMatchObject({ code: 'edition_unavailable' });
    await expect(
      ceSpreadsheetStub.applyMarketplaceSpreadsheetImport({} as never, 't1', 'u1', {} as never)
    ).rejects.toMatchObject({ code: 'edition_unavailable' });

    const catalogRes = await ceCatalogActionsStub.getProductMarketplaceOverviewAction('svc-1');
    expect(isActionMessageError(catalogRes)).toBe(true);
    expect(getErrorMessage(catalogRes)).toMatch(/Pro|Enterprise/i);

    const clientRes = await ceClientActionsStub.getClientMarketplaceAllocationsAction('client-1');
    expect(isActionMessageError(clientRes)).toBe(true);
    expect(getErrorMessage(clientRes)).toMatch(/Pro|Enterprise/i);

    const contractRes = await ceClientActionsStub.previewContractItemImpactAction({
      clientContractId: 'cc-1',
      contractLineId: 'line-1',
      serviceId: 'svc-1',
    });
    expect(isActionMessageError(contractRes)).toBe(true);
    expect(getErrorMessage(contractRes)).toMatch(/Pro|Enterprise/i);
  });

  it('no CE stub file under packages/ee/src/{components,lib/actions}/marketplace imports from ee/', () => {
    const repoRoot = path.resolve(__dirname, '../../../../..');
    const stubDirs = [
      path.join(repoRoot, 'packages/ee/src/components/marketplace'),
      path.join(repoRoot, 'packages/ee/src/lib/actions/marketplace'),
      path.join(repoRoot, 'packages/ee/src/lib/integrations/marketplace'),
    ];
    for (const dir of stubDirs) {
      const files = fs.readdirSync(dir).filter((f) => f.endsWith('.ts') || f.endsWith('.tsx'));
      expect(files.length).toBeGreaterThan(0);
      for (const file of files) {
        const content = fs.readFileSync(path.join(dir, file), 'utf8');
        expect(content).not.toMatch(/from\s+['"](?:\.\.\/)*ee\//);
        expect(content).not.toMatch(/from\s+['"]@ee\//);
      }
    }
  });
});
