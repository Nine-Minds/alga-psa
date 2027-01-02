'use client';

import React from 'react';
import { formatAssetConditionSummary } from '@alga-psa/shared/lib/assets/assetConditionsSchema';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import type { RecurringAssetRule } from '../../lib/recurring/definitionInput';
import { useAssetRulePreview } from './useAssetRulePreview';

export interface AssetRuleMatchesPreviewProps {
  id: string;
  /** Null previews across every client; a client id previews that client's devices. */
  clientId: string | null;
  rule: RecurringAssetRule | null;
}

/**
 * How many devices the rule matches right now, and which — the same per-device line the generated
 * ticket's first comment carries, formatted here in the viewer's own locale.
 *
 * A reminder, not a promise: the preview is narrowed to what this user may read, while generation runs
 * as the system, so a user whose asset access is narrowed can see fewer devices than will be linked.
 */
export function AssetRuleMatchesPreview({ id, clientId, rule }: AssetRuleMatchesPreviewProps) {
  const { t } = useTranslation('features/tickets');
  const { preview, error, loading } = useAssetRulePreview(clientId, rule);

  if (rule === null) return null;
  if (error) return <p id={id} className="text-sm text-[rgb(var(--color-text-500))]">{error}</p>;
  if (!preview) {
    return (
      <p id={id} className="text-sm text-[rgb(var(--color-text-500))]">
        {loading ? t('recurring.assetRule.preview.loading', 'Counting matching devices…') : ''}
      </p>
    );
  }

  // The count is of the devices this viewer may read, while the truncation is of the read behind it,
  // so a truncated preview can only promise a floor: "at least N, and more match". Claiming "more than
  // N" would overstate for a viewer whose asset reads are narrowed, where N may be all they can see.
  const summary = preview.truncated
    ? t('recurring.assetRule.preview.countTruncated', 'Devices matching now: at least {{total}}, and more match than this preview lists', { total: preview.count })
    : t('recurring.assetRule.preview.count', 'Devices matching now: {{total}}', { total: preview.count });

  return (
    <div id={id} className="text-sm">
      {preview.count === 0 ? (
        <p className="text-[rgb(var(--color-text-500))]">{t('recurring.assetRule.preview.none', 'No device matches now')}</p>
      ) : (
        <details>
          <summary className="cursor-pointer text-[rgb(var(--color-primary-600))]">{summary}</summary>
          <ul className="mt-head list-disc pl-indent text-[rgb(var(--color-text-600))]">
            {preview.matches.map((asset) => (
              <li key={asset.asset_id}>
                {formatAssetConditionSummary(asset, {
                  fields: preview.fields,
                  translate: (key, defaultValue, params) => t(`recurring.assetRule.summary.${key}`, defaultValue, params ?? {}),
                })}
              </li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}

export default AssetRuleMatchesPreview;
