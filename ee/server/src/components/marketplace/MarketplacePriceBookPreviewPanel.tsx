'use client';

import React, { useMemo } from 'react';
import { Badge, type BadgeVariant } from '@alga-psa/ui/components/Badge';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { DataTable } from '@alga-psa/ui/components/DataTable';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import { Label } from '@alga-psa/ui/components/Label';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { useCurrencyFormat } from '@alga-psa/ui/lib/currency/useCurrencyFormat';
import type { ColumnDefinition } from '@alga-psa/types';
import type {
  MarketplaceCostSourceKind,
  MarketplaceSpreadsheetMonetaryDestination,
} from '../../lib/integrations/marketplace';
export type { MarketplaceSpreadsheetMonetaryDestination };
import { formatDecimalMoney } from './marketplaceFormatting';
import { costSourceLabel } from './marketplaceLabels';

export interface MarketplacePriceBookPreviewRowView {
  sourceRow: number;
  matchStatus: 'matched' | 'unmatched' | 'ambiguous';
  productName: string | null;
  productSku: string | null;
  vendorName: string | null;
  offerCode: string | null;
  offerName: string | null;
  billingTerm: string | null;
  commitmentTerm: string | null;
  unitOfMeasure: string;
  effectiveDate: string;
  wholesaleCost: string | null;
  wholesaleCurrency: string | null;
  suggestedRetail: string | null;
  suggestedRetailCurrency: string | null;
  sellPrices: Array<{
    header: string;
    currency: string | null;
    amountText: string;
    minorUnits: number | null;
    error: string | null;
  }>;
  existingOfferAuthorityPolicy: MarketplaceCostSourceKind | null;
  selectedAuthorityPolicy: MarketplaceCostSourceKind | null;
  competingSources: MarketplaceCostSourceKind[];
  requiresAuthorityChoice: boolean;
  validationError: string | null;
  refusedWholesaleCost?: { text: string; reason: string };
  refusedSuggestedRetail?: { text: string; reason: string };
}

export interface MarketplacePriceBookPreviewData {
  monetaryDestinations: MarketplaceSpreadsheetMonetaryDestination[];
  rows: MarketplacePriceBookPreviewRowView[];
  summary: {
    totalRows: number;
    wholesaleRows: number;
    matchedProducts: number;
    unmatchedProducts: number;
    ambiguousProducts: number;
    authorityConflicts: number;
    invalidRows: number;
  };
  hasUnresolvedAuthorityConflicts: boolean;
  previewToken: string;
}

export interface MarketplaceMonetaryDestinationsBannerProps {
  destinations: MarketplaceSpreadsheetMonetaryDestination[];
}

export function MarketplaceMonetaryDestinationsBanner({
  destinations,
}: MarketplaceMonetaryDestinationsBannerProps): React.JSX.Element | null {
  const { t } = useTranslation('msp/billing-settings');
  if (destinations.length === 0) return null;

  const destinationLabel = (d: MarketplaceSpreadsheetMonetaryDestination): { text: string; variant: BadgeVariant } => {
    if (d.destinationKind === 'wholesale_cost') {
      return {
        text: t('priceBooks.import.marketplace.destWholesale', {
          defaultValue: 'Wholesale cost → Supplier offer dated cost',
        }),
        variant: 'info',
      };
    }
    if (d.destinationKind === 'suggested_retail_reference') {
      return {
        text: t('priceBooks.import.marketplace.destMsrp', {
          defaultValue: 'Suggested retail (MSRP) → Reference only (never published as MSP sell price)',
        }),
        variant: 'warning',
      };
    }
    return {
      text: d.currencyCode
        ? t('priceBooks.import.marketplace.destSellCurrency', {
            defaultValue: 'MSP sell price ({{currency}}) → Catalogue price book',
            currency: d.currencyCode,
          })
        : t('priceBooks.import.marketplace.destSell', {
            defaultValue: 'MSP sell price → Catalogue price book',
          }),
      variant: 'success',
    };
  };

  return (
    <div
      id="price-book-marketplace-destinations"
      className="space-y-head rounded-md border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-card))] p-tile"
    >
      <div className="text-xs font-semibold uppercase tracking-wide text-[rgb(var(--color-text-700))]">
        {t('priceBooks.import.marketplace.destinationsTitle', {
          defaultValue: 'Monetary column destinations',
        })}
      </div>
      <div className="flex flex-wrap gap-toolbar">
        {destinations.map((dest) => {
          const info = destinationLabel(dest);
          return (
            <div
              key={`${dest.header}:${dest.target}`}
              className="flex items-center gap-toolbar rounded border border-[rgb(var(--color-border-200))] px-inset-x py-fact text-xs"
            >
              <span className="font-medium text-[rgb(var(--color-text-900))]">{dest.header}:</span>
              <Badge variant={info.variant}>{info.text}</Badge>
            </div>
          );
        })}
      </div>
    </div>
  );
}

export interface MarketplacePriceBookPreviewPanelProps {
  preview: MarketplacePriceBookPreviewData;
  busy?: boolean;
  onSelectDefaultAuthority?: (policy: MarketplaceCostSourceKind) => void;
  onSelectRowAuthority?: (sourceRow: number, policy: MarketplaceCostSourceKind) => void;
}

export default function MarketplacePriceBookPreviewPanel({
  preview,
  busy = false,
  onSelectDefaultAuthority,
  onSelectRowAuthority,
}: MarketplacePriceBookPreviewPanelProps): React.JSX.Element {
  const { t } = useTranslation('msp/billing-settings');
  const { t: tCommon } = useTranslation('common');
  const format = useCurrencyFormat();

  const columns: ColumnDefinition<MarketplacePriceBookPreviewRowView>[] = useMemo(() => {
    /** An amount in the file that is not imported, and why. */
    const refusedAmount = (column: string, { text, reason }: { text: string; reason: string }): string =>
      reason === 'ambiguous'
        ? tCommon('csvFile.values.ambiguousNumber', {
            defaultValue:
              '{{column}}: "{{value}}" can mean a decimal number or thousands, so it is not imported. Change the decimal mark, or correct the file.',
            column,
            value: text,
          })
        : tCommon('csvFile.values.unusableAmount', {
            defaultValue:
              '{{column}}: "{{value}}" is not an amount that can be used, so it is not imported. Check the decimal mark, or correct the file.',
            column,
            value: text,
          });
    const wholesaleTitle = t('priceBooks.import.marketplace.columns.wholesale', {
      defaultValue: 'Wholesale cost (offer)',
    });
    const msrpTitle = t('priceBooks.import.marketplace.columns.msrp', {
      defaultValue: 'Suggested retail (ref only)',
    });

    return [
      {
        title: t('priceBooks.import.preview.columns.row', { defaultValue: 'Row' }),
        dataIndex: 'sourceRow' as const,
        keep: 6,
        kind: 'number',
        render: (_: unknown, row) => row.sourceRow,
      },
      {
        title: t('priceBooks.import.marketplace.columns.product', { defaultValue: 'Product' }),
        dataIndex: 'productName',
        kind: 'name',
        keep: 'always',
        render: (_: unknown, row) => (
          <div>
            <div className="font-medium text-[rgb(var(--color-text-900))]">
              {row.productName ?? '—'}
            </div>
            {row.productSku && (
              <div className="text-xs font-identifier text-[rgb(var(--color-text-600))]">
                {row.productSku}
              </div>
            )}
          </div>
        ),
      },
      {
        title: t('priceBooks.import.marketplace.columns.offer', { defaultValue: 'Supplier offer' }),
        dataIndex: 'offerName',
        kind: 'text',
        keep: 3,
        render: (_: unknown, row) => (
          <div className="text-xs">
            <div>{[row.vendorName, row.offerCode ?? row.offerName].filter(Boolean).join(' · ') || '—'}</div>
            {(row.commitmentTerm || row.billingTerm) && (
              <div className="text-[rgb(var(--color-text-500))]">
                {[row.commitmentTerm, row.billingTerm].filter(Boolean).join(' / ')}
              </div>
            )}
          </div>
        ),
      },
      {
        title: wholesaleTitle,
        dataIndex: 'wholesaleCost',
        kind: 'number',
        keep: 2,
        render: (_: unknown, row) =>
          row.wholesaleCost
            ? formatDecimalMoney(format, row.wholesaleCost, row.wholesaleCurrency)
            : '—',
      },
      {
        title: msrpTitle,
        dataIndex: 'suggestedRetail',
        kind: 'status',
        keep: 4,
        render: (_: unknown, row) =>
          row.suggestedRetail
            ? formatDecimalMoney(format, row.suggestedRetail, row.suggestedRetailCurrency)
            : row.refusedSuggestedRetail
              ? <div className="text-xs">{refusedAmount(msrpTitle, row.refusedSuggestedRetail)}</div>
              : '—',
      },
      {
        title: t('priceBooks.import.marketplace.columns.sell', {
          defaultValue: 'MSP sell price (catalogue)',
        }),
        dataIndex: 'sellPrices',
        kind: 'number',
        keep: 1,
        sortable: false,
        render: (_: unknown, row) =>
          row.sellPrices.length > 0 ? (
            <div className="space-y-title text-xs tabular-nums">
              {row.sellPrices.map((cell, idx) => (
                <div key={`${cell.header}-${idx}`}>
                  {cell.minorUnits !== null && cell.currency
                    ? format.money(cell.minorUnits, cell.currency)
                    : cell.amountText}
                </div>
              ))}
            </div>
          ) : (
            '—'
          ),
      },
      {
        title: t('priceBooks.import.marketplace.columns.authority', {
          defaultValue: 'Source of authority',
        }),
        dataIndex: 'selectedAuthorityPolicy',
        kind: 'control',
        keep: 5,
        sortable: false,
        render: (_: unknown, row) => (
          <div className="space-y-fact">
            {row.competingSources.length > 1 ? (
              <>
                <Badge variant={row.requiresAuthorityChoice ? 'warning' : 'info'}>
                  {t('priceBooks.import.marketplace.competingBadge', {
                    defaultValue: 'Competing: {{sources}}',
                    sources: row.competingSources.map((source) => costSourceLabel(t, source)).join(', '),
                  })}
                </Badge>
                {onSelectRowAuthority && (
                  <CustomSelect
                    id={`price-book-row-authority-${row.sourceRow}`}
                    value={row.selectedAuthorityPolicy ?? ''}
                    onValueChange={(value) =>
                      onSelectRowAuthority(row.sourceRow, value as MarketplaceCostSourceKind)
                    }
                    disabled={busy}
                    placeholder={t('priceBooks.import.marketplace.chooseAuthority', {
                      defaultValue: 'Select governing source',
                    })}
                    options={[
                      {
                        value: 'provider_api',
                        label: t('priceBooks.import.marketplace.authorityOptions.providerApi', {
                          defaultValue: 'Provider API governs',
                        }),
                      },
                      {
                        value: 'csv_import',
                        label: t('priceBooks.import.marketplace.authorityOptions.csvImport', {
                          defaultValue: 'CSV import governs',
                        }),
                      },
                      {
                        value: 'statement',
                        label: t('priceBooks.import.marketplace.authorityOptions.statement', {
                          defaultValue: 'Statement governs',
                        }),
                      },
                      {
                        value: 'manual',
                        label: t('priceBooks.import.marketplace.authorityOptions.manual', {
                          defaultValue: 'Manual governs',
                        }),
                      },
                    ]}
                  />
                )}
              </>
            ) : row.validationError ? (
              <Badge variant="error">
                {row.refusedWholesaleCost
                  ? refusedAmount(wholesaleTitle, row.refusedWholesaleCost)
                  : row.validationError}
              </Badge>
            ) : (
              <Badge variant="success">
                {costSourceLabel(t, row.selectedAuthorityPolicy ?? 'csv_import')}
              </Badge>
            )}
          </div>
        ),
      },
    ];
  }, [busy, format, onSelectRowAuthority, t, tCommon]);

  return (
    <div id="price-book-marketplace-preview" className="space-y-block">
      <MarketplaceMonetaryDestinationsBanner destinations={preview.monetaryDestinations} />

      {preview.hasUnresolvedAuthorityConflicts && (
        <Alert id="price-book-marketplace-authority-alert" variant="warning">
          <AlertDescription className="space-y-head">
            <div>
              {t('priceBooks.import.marketplace.authorityConflictMessage', {
                defaultValue:
                  'One or more rows share a supplier offer identity with an existing API or statement cost observation. Choose which source governs before applying; all competing observations remain preserved for reconciliation.',
              })}
            </div>
            {onSelectDefaultAuthority && (
              <div className="max-w-xs space-y-label">
                <Label htmlFor="price-book-default-authority-policy">
                  {t('priceBooks.import.marketplace.defaultAuthorityLabel', {
                    defaultValue: 'Apply source-of-authority policy to conflicting rows',
                  })}
                </Label>
                <CustomSelect
                  id="price-book-default-authority-policy"
                  value=""
                  onValueChange={(value) =>
                    onSelectDefaultAuthority(value as MarketplaceCostSourceKind)
                  }
                  disabled={busy}
                  placeholder={t('priceBooks.import.marketplace.chooseAuthority', {
                    defaultValue: 'Select governing source',
                  })}
                  options={[
                    {
                      value: 'provider_api',
                      label: t('priceBooks.import.marketplace.authorityOptions.providerApiRetainCsv', {
                        defaultValue: 'Provider API governs (retain CSV for reconciliation)',
                      }),
                    },
                    {
                      value: 'csv_import',
                      label: t('priceBooks.import.marketplace.authorityOptions.csvImportRetainApi', {
                        defaultValue: 'CSV import governs (retain API for reconciliation)',
                      }),
                    },
                    {
                      value: 'statement',
                      label: t('priceBooks.import.marketplace.authorityOptions.statement', {
                        defaultValue: 'Statement governs',
                      }),
                    },
                    {
                      value: 'manual',
                      label: t('priceBooks.import.marketplace.authorityOptions.manualCost', {
                        defaultValue: 'Manual cost governs',
                      }),
                    },
                  ]}
                />
              </div>
            )}
          </AlertDescription>
        </Alert>
      )}

      <div className="space-y-fact">
        <h3 className="text-sm font-semibold text-[rgb(var(--color-text-900))]">
          {t('priceBooks.import.marketplace.rowsTitle', {
            count: preview.summary.wholesaleRows,
            defaultValue: 'Supplier offer wholesale & reference preview ({{count}} rows)',
            defaultValue_one: 'Supplier offer wholesale & reference preview ({{count}} row)',
          })}
        </h3>
        <DataTable
          id="price-book-marketplace-rows-table"
          data={preview.rows}
          columns={columns}
          pagination
          pageSize={10}
        />
      </div>
    </div>
  );
}
