'use client';

import React, { useState } from 'react';
import useSWR from 'swr';
import { ArrowLeftRight } from 'lucide-react';
import type { AssetCheckoutRecord, AssetCheckoutViewer } from '@alga-psa/types';
import { Badge } from '@alga-psa/ui/components/Badge';
import { BentoChip, BentoTile, BentoTileEmpty } from '@alga-psa/ui/components/bento';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@alga-psa/ui/components/Table';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { getAssetCheckouts } from '../../actions/assetCheckoutActions';
import { unwrapAssetActionResult } from '../../actions/assetActionErrors';
import { useAssetSurfaceControls } from '../../context/AssetSurfaceAccessContext';
import { CheckoutHolderChip } from './CheckoutHolderChip';
import { RequestedCheckoutControls } from './CheckoutRequestControls';
import {
  acceptanceBadgeVariant,
  acceptanceStateLabel,
  assetCheckoutsCacheKey,
  checkoutSourceLabel,
  formatCheckoutInstant,
  formatExpectedCheckinDate,
} from './checkoutUiUtils';

const INITIAL_VISIBLE_ROWS = 5;

export interface AssetCheckoutsPanelProps {
  assetId: string;
  /** Optional override for controlled rendering/testing; when omitted, reads via SWR. */
  checkoutsOverride?: AssetCheckoutRecord[];
  /** Optional override for controlled rendering/testing (S25). */
  viewerOverride?: AssetCheckoutViewer | null;
}

/**
 * Asset detail Checkouts ledger panel (F021), mounted only when `asset-checkout` is enabled.
 * Shares the `['asset', assetId, 'checkouts']` SWR key with `AssetHolderRow`.
 */
export function AssetCheckoutsPanel({ assetId, checkoutsOverride, viewerOverride }: AssetCheckoutsPanelProps) {
  const { t } = useTranslation('msp/assets');
  const { canUpdate } = useAssetSurfaceControls();
  const [showAll, setShowAll] = useState(false);

  const shouldFetch = Boolean(assetId) && checkoutsOverride === undefined;
  const { data, isLoading, error } = useSWR(
    shouldFetch ? assetCheckoutsCacheKey(assetId) : null,
    async ([, aid]) => unwrapAssetActionResult(await getAssetCheckouts(aid))
  );

  const checkouts = checkoutsOverride !== undefined ? checkoutsOverride : (data?.checkouts ?? []);
  const viewer = viewerOverride !== undefined ? viewerOverride : (data?.viewer ?? null);
  const hasMore = checkouts.length > INITIAL_VISIBLE_ROWS;
  const visibleRows = showAll ? checkouts : checkouts.slice(0, INITIAL_VISIBLE_ROWS);

  const action = hasMore ? (
    <button
      id="asset-bento-checkouts-toggle-all"
      type="button"
      onClick={() => setShowAll((prev) => !prev)}
      className="text-xs font-medium text-[rgb(var(--color-primary-600))] hover:underline"
    >
      {showAll
        ? t('assetCheckouts.panel.showLess', { defaultValue: 'Show less' })
        : t('assetCheckouts.panel.showAll', {
            defaultValue: 'Show all ({{count}})',
            count: checkouts.length,
          })}
    </button>
  ) : undefined;

  return (
    <BentoTile
      id="asset-bento-checkouts"
      title={t('assetCheckouts.panel.title', { defaultValue: 'Checkouts' })}
      icon={<ArrowLeftRight className="h-4 w-4" />}
      action={action}
    >
      {error ? (
        <BentoTileEmpty id="asset-bento-checkouts-error">
          {t('assetCheckouts.panel.loadError', { defaultValue: 'Unable to load checkout history.' })}
        </BentoTileEmpty>
      ) : isLoading && checkouts.length === 0 ? (
        <BentoTileEmpty id="asset-bento-checkouts-loading">
          {t('common.states.loading', { defaultValue: 'Loading...' })}
        </BentoTileEmpty>
      ) : checkouts.length === 0 ? (
        <BentoTileEmpty id="asset-bento-checkouts-empty">
          {t('assetCheckouts.panel.empty', {
            defaultValue: 'No checkouts recorded for this asset yet.',
          })}
        </BentoTileEmpty>
      ) : (
        <div className="overflow-x-auto -mx-1">
          <Table id="asset-checkouts-table" className="text-xs">
            <TableHeader>
              <TableRow className="border-b border-[rgb(var(--color-border-200))]">
                <TableHead className="h-8 px-2 text-xs font-medium text-[rgb(var(--color-text-500))]">
                  {t('assetCheckouts.panel.columns.holder', { defaultValue: 'Holder' })}
                </TableHead>
                <TableHead className="h-8 px-2 text-xs font-medium text-[rgb(var(--color-text-500))]">
                  {t('assetCheckouts.panel.columns.checkedOut', { defaultValue: 'Checked out' })}
                </TableHead>
                <TableHead className="h-8 px-2 text-xs font-medium text-[rgb(var(--color-text-500))]">
                  {t('assetCheckouts.panel.columns.due', { defaultValue: 'Expected check-in' })}
                </TableHead>
                <TableHead className="h-8 px-2 text-xs font-medium text-[rgb(var(--color-text-500))]">
                  {t('assetCheckouts.panel.columns.checkedIn', { defaultValue: 'Checked in' })}
                </TableHead>
                <TableHead className="h-8 px-2 text-xs font-medium text-[rgb(var(--color-text-500))]">
                  {t('assetCheckouts.panel.columns.details', { defaultValue: 'Details' })}
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {visibleRows.map((row) => {
                const checkedOutDate = formatCheckoutInstant(row.checked_out_at);
                const expectedDate = formatExpectedCheckinDate(row.expected_checkin_at);
                const checkedInDate = formatCheckoutInstant(row.checked_in_at);
                const acceptanceVariant = acceptanceBadgeVariant(row.acceptance_state);
                const isOpen = row.state === 'open' && !row.checked_in_at;

                return (
                  <TableRow
                    key={row.checkout_id}
                    id={`asset-checkout-row-${row.checkout_id}`}
                    className="border-b border-[rgb(var(--color-border-100))] align-top"
                  >
                    <TableCell className="px-2 py-list-row align-top">
                      <CheckoutHolderChip
                        id={`asset-checkout-row-holder-${row.checkout_id}`}
                        holderKind={row.holder_kind}
                        holderId={row.holder_id}
                        holderName={row.holder_name}
                        holderClientId={row.holder_client_id}
                        revalidateAssetId={assetId}
                      />
                    </TableCell>

                    <TableCell className="px-2 py-list-row align-top whitespace-nowrap">
                      <div className="text-[rgb(var(--color-text-800))]">{checkedOutDate ?? '—'}</div>
                      {row.checked_out_by_name ? (
                        <div className="text-[11px] text-[rgb(var(--color-text-500))]">
                          {t('assetCheckouts.panel.byActor', {
                            defaultValue: 'by {{name}}',
                            name: row.checked_out_by_name,
                          })}
                        </div>
                      ) : null}
                    </TableCell>

                    <TableCell className="px-2 py-list-row align-top whitespace-nowrap">
                      {expectedDate ? (
                        <div className="flex flex-col items-start gap-fact">
                          <span
                            className={
                              row.is_overdue
                                ? 'font-medium text-[rgb(var(--badge-error-text))]'
                                : 'text-[rgb(var(--color-text-700))]'
                            }
                          >
                            {expectedDate}
                          </span>
                          {row.is_overdue ? (
                            <Badge variant="error" size="sm">
                              {t('assetCheckouts.badges.overdue', { defaultValue: 'Overdue' })}
                            </Badge>
                          ) : null}
                        </div>
                      ) : (
                        <span className="text-[rgb(var(--color-text-400))]">—</span>
                      )}
                    </TableCell>

                    <TableCell className="px-2 py-list-row align-top whitespace-nowrap">
                      {row.state === 'requested' ? (
                        <Badge id={`asset-checkout-row-requested-badge-${row.checkout_id}`} variant="warning" size="sm">
                          {t('assetCheckouts.badges.requested', { defaultValue: 'Requested' })}
                        </Badge>
                      ) : row.state === 'rejected' ? (
                        <div className="flex flex-col items-start gap-fact">
                          <Badge id={`asset-checkout-row-rejected-badge-${row.checkout_id}`} variant="error" size="sm">
                            {t('assetCheckouts.badges.rejected', { defaultValue: 'Rejected' })}
                          </Badge>
                          {row.checked_in_by_name ? (
                            <div className="text-[11px] text-[rgb(var(--color-text-500))]">
                              {t('assetCheckouts.panel.byActor', {
                                defaultValue: 'by {{name}}',
                                name: row.checked_in_by_name,
                              })}
                            </div>
                          ) : null}
                        </div>
                      ) : isOpen ? (
                        <BentoChip tone="info">
                          {t('assetCheckouts.states.open', { defaultValue: 'Open' })}
                        </BentoChip>
                      ) : checkedInDate ? (
                        <div>
                          <div className="text-[rgb(var(--color-text-800))]">{checkedInDate}</div>
                          {row.checked_in_by_name ? (
                            <div className="text-[11px] text-[rgb(var(--color-text-500))]">
                              {t('assetCheckouts.panel.byActor', {
                                defaultValue: 'by {{name}}',
                                name: row.checked_in_by_name,
                              })}
                            </div>
                          ) : null}
                        </div>
                      ) : (
                        <BentoChip tone="neutral">{row.state}</BentoChip>
                      )}
                    </TableCell>

                    <TableCell className="px-2 py-list-row align-top min-w-[160px]">
                      <div className="flex flex-wrap items-center gap-1">
                        <BentoChip tone="neutral">{checkoutSourceLabel(t, row.source)}</BentoChip>
                        {acceptanceVariant ? (
                          <Badge variant={acceptanceVariant} size="sm">
                            {acceptanceStateLabel(t, row.acceptance_state)}
                          </Badge>
                        ) : null}
                      </div>
                      {row.state === 'rejected' && row.rejection_note ? (
                        <div
                          id={`asset-checkout-row-rejection-note-${row.checkout_id}`}
                          className="mt-fact text-[11px] text-[rgb(var(--color-text-500))]"
                        >
                          {t('assetCheckouts.requests.rejectionReason', {
                            defaultValue: 'Reason: {{note}}',
                            note: row.rejection_note,
                          })}
                        </div>
                      ) : null}
                      {row.state === 'requested' ? (
                        <div className="mt-fact flex flex-wrap items-center gap-1.5">
                          {row.requested_by_name ? (
                            <span className="text-[11px] text-[rgb(var(--color-text-500))]">
                              {t('assetCheckouts.requests.requestedBy', {
                                defaultValue: 'Requested by {{name}}',
                                name: row.requested_by_name,
                              })}
                            </span>
                          ) : null}
                          <RequestedCheckoutControls
                            idPrefix={`asset-checkout-row-${row.checkout_id}`}
                            assetId={assetId}
                            checkout={row}
                            viewer={viewer}
                            canUpdate={canUpdate}
                          />
                        </div>
                      ) : null}
                      {row.checkout_note ? (
                        <p className="mt-fact text-[11px] text-[rgb(var(--color-text-700))] break-words">
                          <span className="font-medium text-[rgb(var(--color-text-500))]">
                            {t('assetCheckouts.panel.outNotePrefix', { defaultValue: 'Out:' })}{' '}
                          </span>
                          {row.checkout_note}
                        </p>
                      ) : null}
                      {row.checkin_note ? (
                        <p className="mt-0.5 text-[11px] text-[rgb(var(--color-text-700))] break-words">
                          <span className="font-medium text-[rgb(var(--color-text-500))]">
                            {t('assetCheckouts.panel.inNotePrefix', { defaultValue: 'In:' })}{' '}
                          </span>
                          {row.checkin_note}
                        </p>
                      ) : null}
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        </div>
      )}
    </BentoTile>
  );
}
