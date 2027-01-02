'use client';

import React, { useState } from 'react';
import useSWR from 'swr';
import { Link2 } from 'lucide-react';
import { BentoChip, BentoTile, BentoTileEmpty, type BentoChipTone } from '@alga-psa/ui/components/bento';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { getAssetCustodyHistory } from '../../actions/assetCustodyActions';
import {
  CUSTODY_HISTORY_KIND_TEXT,
  type CustodyHistoryKind,
} from '../../lib/custodyHistoryKinds';
import type { CustodyHistory, CustodyHistoryEntry } from '../../lib/custodyHistory';
import { custodyOutcome } from './custodyClient';

const INITIAL_VISIBLE_ROWS = 8;

const SOURCE_DEFAULTS: Record<CustodyHistoryEntry['source'], string> = {
  approval: 'Approval',
  checkout: 'Checkout',
  acceptance: 'Acceptance',
  receiving: 'Receiving',
  custody: 'Custody',
  delivery: 'Delivery',
  staging: 'Staging',
};

const SOURCE_TONE: Record<CustodyHistoryEntry['source'], BentoChipTone> = {
  approval: 'info',
  checkout: 'neutral',
  acceptance: 'success',
  receiving: 'warning',
  custody: 'warning',
  delivery: 'info',
  staging: 'info',
};

export function assetCustodyHistoryCacheKey(assetId: string): readonly ['asset', string, 'custody-history'] {
  return ['asset', assetId, 'custody-history'] as const;
}

function formatInstant(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? '' : date.toLocaleString();
}

export interface AssetCustodyTimelinePanelProps {
  assetId: string;
  /** Controlled rendering/testing; when omitted the panel reads through SWR. */
  entriesOverride?: CustodyHistoryEntry[];
}

/**
 * Chain-of-custody timeline on the asset detail page (S45 / F096). One ordered list merging checkouts,
 * approvals, acceptance, custody, receiving, delivery and staging. Mounted only when `asset-checkout` is on.
 * Shows names (actor, holder, location), never ids. Newest first; the API returns oldest first.
 */
export function AssetCustodyTimelinePanel({ assetId, entriesOverride }: AssetCustodyTimelinePanelProps) {
  const { t } = useTranslation('msp/assets');
  const [showAll, setShowAll] = useState(false);

  const shouldFetch = Boolean(assetId) && entriesOverride === undefined;
  const { data, isLoading, error } = useSWR(
    shouldFetch ? assetCustodyHistoryCacheKey(assetId) : null,
    async ([, aid]) => {
      const outcome = custodyOutcome<CustodyHistory>(await getAssetCustodyHistory(aid as string));
      if (!outcome.ok) throw new Error(outcome.message);
      return outcome.data;
    }
  );

  const entries = entriesOverride ?? data?.entries ?? [];
  const newestFirst = [...entries].reverse();
  const visible = showAll ? newestFirst : newestFirst.slice(0, INITIAL_VISIBLE_ROWS);
  const hasMore = newestFirst.length > INITIAL_VISIBLE_ROWS;

  const action = hasMore ? (
    <button
      id="asset-bento-custody-timeline-toggle-all"
      type="button"
      onClick={() => setShowAll((prev) => !prev)}
      className="text-xs font-medium text-[rgb(var(--color-primary-600))] hover:underline"
    >
      {showAll
        ? t('assetCustodyHistory.showLess', { defaultValue: 'Show less' })
        : t('assetCustodyHistory.showAll', { defaultValue: 'Show all ({{count}})', count: newestFirst.length })}
    </button>
  ) : undefined;

  return (
    <BentoTile
      id="asset-bento-custody-timeline"
      title={t('assetCustodyHistory.title', { defaultValue: 'Chain of custody' })}
      icon={<Link2 className="h-4 w-4" />}
      action={action}
    >
      {error ? (
        <BentoTileEmpty id="asset-bento-custody-timeline-error">
          {t('assetCustodyHistory.loadError', { defaultValue: 'Unable to load the chain of custody.' })}
        </BentoTileEmpty>
      ) : isLoading && entries.length === 0 ? (
        <BentoTileEmpty id="asset-bento-custody-timeline-loading">
          {t('common.states.loading', { defaultValue: 'Loading...' })}
        </BentoTileEmpty>
      ) : entries.length === 0 ? (
        <BentoTileEmpty id="asset-bento-custody-timeline-empty">
          {t('assetCustodyHistory.empty', { defaultValue: 'No custody activity recorded for this asset yet.' })}
        </BentoTileEmpty>
      ) : (
        <ol id="asset-custody-timeline-list" className="space-y-fact">
          {visible.map((entry) => {
            const title = t(`assetCustodyHistory.kinds.${entry.kind}`, {
              defaultValue: CUSTODY_HISTORY_KIND_TEXT[entry.kind as CustodyHistoryKind] ?? entry.summary,
            });
            const details = [
              entry.holder
                ? t('assetCustodyHistory.holder', { defaultValue: 'Holder: {{name}}', name: entry.holder })
                : null,
              entry.location
                ? t('assetCustodyHistory.location', { defaultValue: 'Location: {{name}}', name: entry.location })
                : null,
              entry.ticket_number
                ? t('assetCustodyHistory.ticket', { defaultValue: 'Ticket {{number}}', number: entry.ticket_number })
                : null,
              entry.actor ? t('assetCustodyHistory.by', { defaultValue: 'By {{name}}', name: entry.actor }) : null,
            ].filter(Boolean);
            return (
              <li
                key={entry.entry_id}
                id={`asset-custody-timeline-entry-${entry.entry_id.replace(/[^a-zA-Z0-9-]/g, '-')}`}
                data-kind={entry.kind}
                data-source={entry.source}
                className="border-b border-[rgb(var(--color-border-100))] pb-line text-xs last:border-b-0"
              >
                <div className="flex flex-wrap items-center gap-toolbar">
                  <span className="font-medium text-[rgb(var(--color-text-800))]">{title}</span>
                  <BentoChip tone={SOURCE_TONE[entry.source]}>
                    {t(`assetCustodyHistory.sources.${entry.source}`, { defaultValue: SOURCE_DEFAULTS[entry.source] })}
                  </BentoChip>
                  <span className="ml-auto text-[rgb(var(--color-text-500))]">{formatInstant(entry.occurred_at)}</span>
                </div>
                {details.length > 0 ? (
                  <div className="mt-title text-[rgb(var(--color-text-600))]">{details.join(' · ')}</div>
                ) : null}
                {entry.note ? <div className="mt-title text-[rgb(var(--color-text-500))]">{entry.note}</div> : null}
              </li>
            );
          })}
        </ol>
      )}
    </BentoTile>
  );
}
