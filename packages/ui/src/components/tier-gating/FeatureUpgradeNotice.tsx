'use client';

import { Lock } from 'lucide-react';
import Link from 'next/link';
import { type TenantTier, TIER_LABELS } from '@alga-psa/types';
import { useTranslation } from '../../lib/i18n/client';

interface FeatureUpgradeNoticeProps {
  /** The name of the feature being gated (e.g., "Billing") */
  featureName: string;
  /** The minimum tier required for this feature */
  requiredTier: TenantTier;
  /** Optional description of the feature */
  description?: string;
  /** Optional upgrade destination supplied by an API edition gate */
  upgradeHref?: string;
  /** Optional upgrade CTA supplied by an API edition gate */
  upgradeLabel?: string;
}

/**
 * Placeholder shown when a user lacks tier access to a feature.
 * Displays an icon, heading, description, and a link to view plans.
 */
export function FeatureUpgradeNotice({
  featureName,
  requiredTier,
  description,
  upgradeHref = '/msp/account',
  upgradeLabel,
}: FeatureUpgradeNoticeProps) {
  const { t } = useTranslation('common');
  const tierLabel = TIER_LABELS[requiredTier];

  return (
    <div className="flex flex-col items-center justify-center min-h-[400px] p-empty text-center">
      <div className="rounded-full bg-muted p-field mb-block">
        <Lock className="w-8 h-8 text-muted-foreground" />
      </div>

      <h2 className="text-xl font-semibold mb-2">
        {t('featureUpgradeNotice.title', { featureName, tierLabel, defaultValue: `${featureName} requires ${tierLabel}` })}
      </h2>

      <p className="text-muted-foreground max-w-md mb-block">
        {description ||
          t('featureUpgradeNotice.description', { tierLabel, featureName, defaultValue: `Upgrade to the ${tierLabel} tier to unlock ${featureName} and more powerful features.` })}
      </p>

      <Link
        href={upgradeHref}
        className="inline-flex items-center justify-center px-control-x min-h-control bg-primary text-primary-foreground hover:bg-primary/90 font-medium rounded-lg transition-colors"
      >
        {upgradeLabel ?? t('featureUpgradeNotice.actions.viewPlans', { defaultValue: 'View plans' })}
      </Link>
    </div>
  );
}
