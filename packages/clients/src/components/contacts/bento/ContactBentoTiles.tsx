'use client';

import React from 'react';
import Link from 'next/link';
import { BriefcaseBusiness } from 'lucide-react';
import { BentoTile, BentoTileEmpty } from '@alga-psa/ui/components/bento/BentoTile';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { formatCurrencyWithSymbol } from '@alga-psa/core/formatters';
import type { ContactRelatedWorkSummary } from '../../../actions/contact-actions/contactBentoActions';

export function centsToMoney(value: string | number | null, currencyCode?: string | null): string {
  if (value == null) return '—';
  const amount = typeof value === 'number' ? value : Number(value);
  if (Number.isNaN(amount)) return '—';
  return formatCurrencyWithSymbol(amount / 100, undefined, currencyCode || 'USD');
}

/** Hairline-separated single-line rows: content left, metadata right-aligned. */
export function TileRows({ children }: { children: React.ReactNode }) {
  return <div className="divide-y divide-[rgb(var(--color-border-100))]">{children}</div>;
}

export function TileRow({
  href,
  onClick,
  leading,
  primary,
  meta,
  emphasize = true,
}: {
  href?: string;
  onClick?: () => void;
  leading?: React.ReactNode;
  primary: React.ReactNode;
  meta?: React.ReactNode;
  emphasize?: boolean;
}) {
  const body = (
    <>
      {leading}
      <span className={`min-w-0 truncate text-sm ${emphasize ? 'font-medium text-[rgb(var(--color-text-800))]' : 'text-[rgb(var(--color-text-700))]'}`}>
        {primary}
      </span>
      {meta != null ? <span className="ml-auto shrink-0 pl-3 text-xs text-[rgb(var(--color-text-500))]">{meta}</span> : null}
    </>
  );
  const interactiveClassName =
    'flex min-w-0 items-center gap-2 py-2 hover:bg-[rgb(var(--color-border-50))] focus:outline-none focus:ring-2 focus:ring-[rgb(var(--color-primary-400))]';
  if (href) {
    return (
      <Link href={href} className={interactiveClassName}>
        {body}
      </Link>
    );
  }
  if (onClick) {
    return (
      <button type="button" onClick={onClick} className={`w-full text-left ${interactiveClassName}`}>
        {body}
      </button>
    );
  }
  return <div className="flex min-w-0 items-center gap-2 py-2">{body}</div>;
}

export function Eyebrow({ children, first = false }: { children: React.ReactNode; first?: boolean }) {
  return (
    <div className={`mb-0.5 text-[10px] font-semibold uppercase tracking-wide text-[rgb(var(--color-text-400))] ${first ? '' : 'mt-3'}`}>
      {children}
    </div>
  );
}

/** Projects and quotes tile shared by the contact bento and the contact-group page. */
export function RelatedWorkTile({
  id,
  relatedWork,
  emptyLabel,
}: {
  id: string;
  relatedWork?: ContactRelatedWorkSummary | null;
  emptyLabel?: string;
}) {
  const { t } = useTranslation('msp/contacts');
  return (
    <BentoTile id={`${id}-related-work-tile`} title={t('contactBento.relatedWork.title', { defaultValue: 'Related work' })} icon={<BriefcaseBusiness className="h-4 w-4" />}>
      {relatedWork?.projects.length || relatedWork?.quotes.length ? (
        <div>
          <Eyebrow first>{t('contactBento.relatedWork.projects', { defaultValue: 'Projects' })}</Eyebrow>
          {relatedWork.projects.length ? (
            <TileRows>
              {relatedWork.projects.map((project) => (
                <TileRow
                  key={project.project_id}
                  href={`/msp/projects/${project.project_id}`}
                  primary={project.project_name || t('contactBento.relatedWork.projectFallback', { defaultValue: 'Project {{number}}', number: project.project_number ?? '' })}
                  meta={(project.status_name ?? t('contactBento.relatedWork.noStatus', { defaultValue: 'No status' })).toLowerCase()}
                  emphasize={false}
                />
              ))}
            </TileRows>
          ) : <BentoTileEmpty id={`${id}-projects-empty`}>{t('contactBento.relatedWork.noProjects', { defaultValue: 'No projects' })}</BentoTileEmpty>}
          <Eyebrow>{t('contactBento.relatedWork.quotes', { defaultValue: 'Quotes' })}</Eyebrow>
          {relatedWork.quotes.length ? (
            <TileRows>
              {relatedWork.quotes.map((quote) => (
                <TileRow
                  key={quote.quote_id}
                  href={`/msp/billing?tab=quotes&quoteId=${quote.quote_id}`}
                  primary={quote.title || quote.quote_number || t('contactBento.relatedWork.quoteFallback', { defaultValue: 'Quote' })}
                  meta={`${(quote.status ?? t('contactBento.relatedWork.noStatusLower', { defaultValue: 'no status' })).toLowerCase()} · ${centsToMoney(quote.total_amount, quote.currency_code)}`}
                  emphasize={false}
                />
              ))}
            </TileRows>
          ) : <BentoTileEmpty id={`${id}-quotes-empty`}>{t('contactBento.relatedWork.noQuotes', { defaultValue: 'No quotes' })}</BentoTileEmpty>}
        </div>
      ) : (
        <BentoTileEmpty id={`${id}-related-empty`}>
          {emptyLabel ?? t('contactBento.relatedWork.empty', { defaultValue: 'No related projects or quotes' })}
        </BentoTileEmpty>
      )}
    </BentoTile>
  );
}
