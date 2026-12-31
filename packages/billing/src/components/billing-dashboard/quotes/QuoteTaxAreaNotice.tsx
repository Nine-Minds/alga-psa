'use client';

import React from 'react';
import type { IQuoteTaxAreaChanges } from '@alga-psa/types';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { Button } from '@alga-psa/ui/components/Button';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';

interface QuoteTaxAreaNoticeProps {
  changes: IQuoteTaxAreaChanges;
  clientName: string;
  /** Region code to display name. */
  areaNames: Record<string, string>;
  /** Drop the kept lines' own area so they follow the client. */
  onUseClientArea: (quoteItemIds: string[]) => void;
  disabled?: boolean;
}

/** Tells the user what changing the client does to the lines' tax areas, before saving. */
export function QuoteTaxAreaNotice({ changes, clientName, areaNames, onUseClientArea, disabled }: QuoteTaxAreaNoticeProps) {
  const { t } = useTranslation('msp/quotes');
  const { changed, kept } = changes;
  const keptAreas = Array.from(new Set(kept.map((line) => areaNames[line.tax_region] ?? line.tax_region))).join(', ');

  return (
    <>
      {changed.length > 0 && (
        <Alert id="quote-tax-areas-changed" variant="info" className="mb-line">
          <AlertDescription>
            {t('quoteForm.taxAreas.changed', {
              count: changed.length,
              clientName,
              defaultValue_one: 'Tax area changed on {{count}} line to match {{clientName}}.',
              defaultValue_other: 'Tax area changed on {{count}} lines to match {{clientName}}.',
            })}
          </AlertDescription>
        </Alert>
      )}
      {kept.length > 0 && (
        <Alert id="quote-tax-areas-kept" variant="warning" className="mb-line">
          <AlertDescription>
            <div className="flex flex-wrap items-center justify-between gap-toolbar">
              <span>
                {t('quoteForm.taxAreas.kept', {
                  count: kept.length,
                  areas: keptAreas,
                  clientName,
                  defaultValue_one: '{{count}} line keeps its own tax area ({{areas}}). Check that it is right for {{clientName}}.',
                  defaultValue_other: '{{count}} lines keep their own tax area ({{areas}}). Check that it is right for {{clientName}}.',
                })}
              </span>
              <Button
                id="quote-tax-areas-use-client"
                type="button"
                variant="outline"
                size="sm"
                disabled={disabled}
                onClick={() => onUseClientArea(kept.map((line) => line.quote_item_id))}
              >
                {t('quoteForm.taxAreas.useClientArea', {
                  clientName,
                  defaultValue: "Use {{clientName}}'s tax area",
                })}
              </Button>
            </div>
          </AlertDescription>
        </Alert>
      )}
    </>
  );
}
