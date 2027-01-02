'use client';

import React from 'react';
import { ExternalLink } from 'lucide-react';
import type { IQuoteExternalSource } from '@alga-psa/types';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';

/** "salesbuildr" -> "Salesbuildr"; "acme_quotes" -> "Acme Quotes". */
export function formatSourceName(system: string): string {
  return system
    .split(/[-_]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ');
}

/** Where an imported quote was ordered, with the number and link the outside tool knows it by. */
export const QuoteExternalSourceLine: React.FC<{ source: IQuoteExternalSource }> = ({ source }) => {
  const { t } = useTranslation('msp/quotes');
  const name = formatSourceName(source.system);
  return (
    <section
      data-testid="quote-external-source"
      className="flex flex-wrap items-center gap-x-block gap-y-fact rounded-lg border border-border p-tile text-sm text-foreground"
    >
      <span>
        {source.external_number
          ? t('quoteExternalSource.orderedWithNumber', {
              defaultValue: 'Ordered in {{source}}, #{{number}}',
              source: name,
              number: source.external_number,
            })
          : t('quoteExternalSource.ordered', { defaultValue: 'Ordered in {{source}}', source: name })}
      </span>
      {source.url ? (
        <a
          id="quote-external-source-link"
          href={source.url}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex items-center gap-toolbar text-primary hover:underline"
        >
          {t('quoteExternalSource.open', { defaultValue: 'Open in {{source}}', source: name })}
          <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
        </a>
      ) : null}
    </section>
  );
};

export default QuoteExternalSourceLine;
