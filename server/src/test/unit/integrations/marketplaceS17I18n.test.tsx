// @vitest-environment jsdom
import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render } from '@testing-library/react';
import { CurrencyFormatProvider } from '@alga-psa/ui/lib/currency/useCurrencyFormat';

const REPO_ROOT = path.resolve(__dirname, '../../../../..');
const LOCALES_ROOT = path.join(REPO_ROOT, 'server/public/locales');
const SUPPORTED_LOCALES = ['en', 'af', 'de', 'es', 'fr', 'it', 'nl', 'pl', 'pt', 'sv', 'xx', 'yy'] as const;

type SupportedLocale = (typeof SUPPORTED_LOCALES)[number];
type LocaleDict = Record<string, unknown>;

const localeState = vi.hoisted(() => ({
  current: 'en' as SupportedLocale,
  cache: new Map<string, LocaleDict>(),
}));

function loadLocaleJson(locale: SupportedLocale, ns: string): LocaleDict {
  const cacheKey = `${locale}:${ns}`;
  const cached = localeState.cache.get(cacheKey);
  if (cached) return cached;
  const raw = JSON.parse(
    fs.readFileSync(path.join(LOCALES_ROOT, locale, `${ns}.json`), 'utf8')
  ) as LocaleDict;
  localeState.cache.set(cacheKey, raw);
  return raw;
}

function resolveDottedKey(dict: LocaleDict, dottedKey: string): string | null {
  let cur: unknown = dict;
  for (const part of dottedKey.split('.')) {
    if (cur && typeof cur === 'object' && !Array.isArray(cur) && part in cur) {
      cur = (cur as Record<string, unknown>)[part];
    } else {
      return null;
    }
  }
  return typeof cur === 'string' ? cur : null;
}

/** Count keys are stored as a plural set (`key_one`, `key_other`, …) without a base key. */
function resolvePluralKey(
  locale: SupportedLocale,
  dict: LocaleDict,
  dottedKey: string,
  count: number
): string | null {
  const category = new Intl.PluralRules(locale === 'xx' || locale === 'yy' ? 'en' : locale).select(count);
  return resolveDottedKey(dict, `${dottedKey}_${category}`);
}

function pluralForms(locale: SupportedLocale): string[] {
  return new Intl.PluralRules(locale === 'xx' || locale === 'yy' ? 'en' : locale)
    .resolvedOptions()
    .pluralCategories.filter((category) => category !== 'many' || locale === 'pl');
}

function strictTranslate(
  defaultNs: string,
  key: string,
  options?: Record<string, unknown>
): string {
  const sep = key.lastIndexOf(':');
  const ns = sep > 0 ? key.slice(0, sep) : defaultNs;
  const dotted = sep > 0 ? key.slice(sep + 1) : key;
  const dict = loadLocaleJson(localeState.current, ns);
  const template =
    (typeof options?.count === 'number'
      ? resolvePluralKey(localeState.current, dict, dotted, options.count)
      : null) ?? resolveDottedKey(dict, dotted);
  if (template === null) {
    throw new Error(
      `Unresolved translation key "${dotted}" in locale "${localeState.current}" namespace "${ns}"`
    );
  }
  return template.replace(/\{\{(\w+)\}\}/g, (_m, token) => String(options?.[token] ?? ''));
}

vi.mock('@alga-psa/ui/lib/i18n/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/ui/lib/i18n/client')>();
  return {
    ...actual,
    useOptionalI18n: () => null,
    useTranslation: (ns = 'common') => ({
      t: (key: string, options?: Record<string, unknown>) =>
        strictTranslate(Array.isArray(ns) ? ns[0] : ns, key, options),
    }),
  };
});

import MarketplacePriceBookPreviewPanel from '@ee/components/marketplace/MarketplacePriceBookPreviewPanel';
import ClientMarketplaceAllocationsPanel from '@ee/components/marketplace/ClientMarketplaceAllocationsPanel';
import { getClientMarketplaceAllocationsAction } from '@ee/lib/actions/marketplace/marketplaceClientAndContractActions';

vi.mock('@ee/lib/actions/marketplace/marketplaceClientAndContractActions', () => ({
  getClientMarketplaceAllocationsAction: vi.fn(async () => ({
    clientId: '00000000-0000-4000-8000-000000000010',
    poolAllocations: [],
    attributedSubscriptions: [],
    hasAnyHeldConflicts: true,
    totalHeldConflictCount: 1,
  })),
}));

afterEach(() => {
  cleanup();
  localeState.current = 'en';
});

function extractVars(str: string): string[] {
  return (str.match(/\{\{[^}]*\}\}/g) ?? []).filter((m) => !m.includes(',')).sort();
}

describe('S17 marketplace locale key consistency & strict runtime resolution', () => {
  const S17_FILES: Array<{ relPath: string; defaultNs: string }> = [
    { relPath: 'ee/server/src/components/marketplace/MarketplacePricingPoliciesPanel.tsx', defaultNs: 'msp/billing-settings' },
    { relPath: 'ee/server/src/components/marketplace/ProductMarketplacePanel.tsx', defaultNs: 'msp/billing-settings' },
    { relPath: 'ee/server/src/components/marketplace/MarketplacePriceBookPreviewPanel.tsx', defaultNs: 'msp/billing-settings' },
    { relPath: 'ee/server/src/components/marketplace/ClientMarketplaceAllocationsPanel.tsx', defaultNs: 'msp/clients' },
    { relPath: 'ee/server/src/components/marketplace/ContractItemMarketplacePanel.tsx', defaultNs: 'msp/contracts' },
    { relPath: 'ee/server/src/components/marketplace/marketplaceLabels.ts', defaultNs: 'msp/billing-settings' },
    { relPath: 'ee/server/src/components/billing/MarketplaceBillingIssueQueueTab.tsx', defaultNs: 'msp/billing' },
    { relPath: 'ee/server/src/components/settings/integrations/MarketplaceIntegrationSettings.tsx', defaultNs: 'msp/settings' },
  ];

  it('resolves every t() key in S17 components across all 12 locale packs without common.* dot typos or variable mismatches', () => {
    const tCallRegex = /(?<![A-Za-z0-9_$])t\(\s*['"]([^'"]+)['"]/g;
    const entryKeys: Array<{ ns: string; key: string }> = [
      { ns: 'msp/clients', key: 'clientDetails.marketplaceAllocations' },
      { ns: 'msp/contracts', key: 'contractLines.marketplaceBinding.openPanel' },
    ];

    for (const { relPath, defaultNs } of S17_FILES) {
      const source = fs.readFileSync(path.join(REPO_ROOT, relPath), 'utf8');
      let m: RegExpExecArray | null;
      tCallRegex.lastIndex = 0;
      while ((m = tCallRegex.exec(source))) {
        const rawKey = m[1];
        expect(rawKey, `${relPath} must use common: prefix instead of common.`).not.toMatch(/^common\./);
        const sep = rawKey.lastIndexOf(':');
        if (sep > 0) {
          entryKeys.push({ ns: rawKey.slice(0, sep), key: rawKey.slice(sep + 1) });
        } else {
          entryKeys.push({ ns: defaultNs, key: rawKey });
        }
      }
    }

    for (const { ns, key } of entryKeys) {
      const isPlural = resolveDottedKey(loadLocaleJson('en', ns), `${key}_other`) !== null;
      const enVal = resolveDottedKey(loadLocaleJson('en', ns), isPlural ? `${key}_other` : key);
      expect(enVal, `Missing English key ${ns}:${key}`).not.toBeNull();
      const enVars = extractVars(enVal!);
      for (const locale of SUPPORTED_LOCALES) {
        const localeKeys = isPlural ? pluralForms(locale).map((form) => `${key}_${form}`) : [key];
        for (const localeKey of localeKeys) {
          const locVal = resolveDottedKey(loadLocaleJson(locale, ns), localeKey);
          expect(locVal, `Missing ${locale} key ${ns}:${localeKey}`).not.toBeNull();
          if (locale !== 'xx' && locale !== 'yy') {
            expect(extractVars(locVal!), `Variable mismatch in ${locale} for ${ns}:${localeKey}`).toEqual(enVars);
          }
        }
      }
    }
  });

  it.each(['en', 'de', 'fr', 'es', 'sv', 'xx', 'yy'] as const)(
    'renders MarketplacePriceBookPreviewPanel strictly without defaultValue fallback in locale %s',
    (locale) => {
      localeState.current = locale;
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
            offerName: 'M365 Business Premium',
            billingTerm: 'monthly',
            commitmentTerm: 'annual',
            unitOfMeasure: 'seat',
            effectiveDate: '2027-01-01',
            wholesaleCost: '18.00',
            wholesaleCurrency: 'CAD',
            suggestedRetail: '26.00',
            suggestedRetailCurrency: 'CAD',
            sellPrices: [{ header: 'MSP Sell Price', currency: 'CAD', amountText: '23.50', minorUnits: 2350, error: null }],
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
        <CurrencyFormatProvider currencyCode="CAD" locale={locale}>
          <MarketplacePriceBookPreviewPanel
            preview={preview}
            onSelectDefaultAuthority={vi.fn()}
            onSelectRowAuthority={vi.fn()}
          />
        </CurrencyFormatProvider>
      );
      const expectedHeading = strictTranslate('msp/billing-settings', 'priceBooks.import.marketplace.destinationsTitle');
      expect(container.textContent).toContain(expectedHeading);
    }
  );

  it('words refused amounts in the language of the user', () => {
    localeState.current = 'de';
    const row = {
      matchStatus: 'matched' as const, productName: 'Router', productSku: 'R-1', vendorName: null, offerCode: null, offerName: null,
      billingTerm: null, commitmentTerm: null, unitOfMeasure: 'unit', effectiveDate: '2027-01-01', wholesaleCost: null, wholesaleCurrency: 'EUR',
      suggestedRetail: null, suggestedRetailCurrency: 'EUR', sellPrices: [], existingOfferAuthorityPolicy: null, selectedAuthorityPolicy: null,
      competingSources: [], requiresAuthorityChoice: false, validationError: null,
    };
    const { container } = render(
      <CurrencyFormatProvider currencyCode="EUR" locale="de">
        <MarketplacePriceBookPreviewPanel
          preview={{
            monetaryDestinations: [],
            rows: [
              {
                ...row, sourceRow: 2, validationError: 'Invalid wholesale cost "1.234" (ambiguous).',
                refusedWholesaleCost: { text: '1.234', reason: 'ambiguous' },
              },
              { ...row, sourceRow: 3, refusedSuggestedRetail: { text: 'abc', reason: 'invalid' } },
            ],
            summary: { totalRows: 2, wholesaleRows: 1, matchedProducts: 2, unmatchedProducts: 0, ambiguousProducts: 0, authorityConflicts: 0, invalidRows: 1 },
            hasUnresolvedAuthorityConflicts: false,
            previewToken: 'sha256:test',
          }}
        />
      </CurrencyFormatProvider>
    );
    const sentence = (key: string, column: string, value: string) => strictTranslate('common', `csvFile.values.${key}`, {
      column: strictTranslate('msp/billing-settings', `priceBooks.import.marketplace.columns.${column}`), value,
    });
    expect(container.textContent).toContain(sentence('ambiguousNumber', 'wholesale', '1.234'));
    expect(container.textContent).toContain(sentence('unusableAmount', 'msrp', 'abc'));
    expect(container.textContent).not.toContain('Invalid wholesale cost');
  });

  it('renders ClientMarketplaceAllocationsPanel resolving common:actions.refresh without missing keys', async () => {
    localeState.current = 'de';
    const { findByText } = render(
      <CurrencyFormatProvider currencyCode="EUR" locale="de">
        <ClientMarketplaceAllocationsPanel clientId="00000000-0000-4000-8000-000000000010" />
      </CurrencyFormatProvider>
    );
    const refreshText = strictTranslate('common', 'actions.refresh');
    const noSubsText = strictTranslate('msp/clients', 'marketplaceAllocations.noSubscriptions');
    expect(await findByText(refreshText)).toBeTruthy();
    expect(await findByText(noSubsText)).toBeTruthy();
    expect(getClientMarketplaceAllocationsAction).toHaveBeenCalledTimes(1);
  });
});
