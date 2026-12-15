'use client';

import React from 'react';
import { formatAssetConditionSummary } from '@alga-psa/shared/lib/assets/assetConditionsSchema';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import type { RecurringAssetRule } from '../../lib/recurring/definitionInput';
import type { RecurringAssetRulePreview } from '../../lib/recurring/types';
import { useAssetRulePreview } from './useAssetRulePreview';

export interface AssetRuleMatchesPreviewProps {
  id: string;
  /** Null previews across every client; a client id previews that client's devices. */
  clientId: string | null;
  rule: RecurringAssetRule | null;
  /** The schedule's own card lifts the asset type options out of its tenant-wide preview. */
  onPreview?: (preview: RecurringAssetRulePreview | null) => void;
}

/**
 * How many devices the rule matches right now, and which — the same per-device line the generated
 * ticket's first comment carries, formatted here in the viewer's own locale.
 *
 * A reminder, not a promise: the preview is narrowed to what this user may read, while generation runs
 * as the system, so a user whose asset access is narrowed can see fewer devices than will be linked.
 */
export function AssetRuleMatchesPreview({ id, clientId, rule, onPreview }: AssetRuleMatchesPreviewProps) {
  const { t } = useTranslation('features/tickets');
  const { preview, error, loading } = useAssetRulePreview(clientId, rule);

  React.useEffect(() => { onPreview?.(preview); }, [preview, onPreview]);

  if (rule === null) return null;
  if (error) return <p id={id} className="text-sm text-[rgb(var(--color-text-500))]">{error}</p>;
  if (!preview) {
    return (
      <p id={id} className="text-sm text-[rgb(var(--color-text-500))]">
        {loading ? t('recurring.assetRule.preview.loading', 'Counting matching devices…') : ''}
      </p>
    );
  }

  const summary = preview.truncated
    ? t('recurring.assetRule.preview.countTruncated', 'Devices matching now: more than {{limit}}', { limit: preview.count })
    : t('recurring.assetRule.preview.count', 'Devices matching now: {{total}}', { total: preview.count });

  return (
    <div id={id} className="text-sm">
      {preview.count === 0 ? (
        <p className="text-[rgb(var(--color-text-500))]">{t('recurring.assetRule.preview.none', 'No device matches now')}</p>
      ) : (
        <details>
          <summary className="cursor-pointer text-[rgb(var(--color-primary-600))]">{summary}</summary>
          <ul className="mt-2 list-disc pl-5 text-[rgb(var(--color-text-600))]">
            {preview.matches.map((asset) => (
              <li key={asset.asset_id}>
                {formatAssetConditionSummary(asset, {
                  fields: preview.fields,
                  translate: (key, defaultValue, params) => t(`recurring.assetRule.summary.${key}`, defaultValue, params),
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
