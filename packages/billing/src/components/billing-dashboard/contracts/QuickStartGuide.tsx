'use client';

import React, { useState } from 'react';
import { Card } from '@alga-psa/ui/components/Card';
import { Button } from '@alga-psa/ui/components/Button';
import { CreateButton } from '@alga-psa/ui/components/CreateButton';
import { Badge } from '@alga-psa/ui/components/Badge';
import {
  Coins,
  FileText,
  Clock,
  Droplet,
  Activity,
  CheckCircle,
  PlayCircle,
  X
} from 'lucide-react';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';

interface QuickStartGuideProps {
  onDismiss?: () => void;
  onCreateContract?: () => void;
}

export const QuickStartGuide: React.FC<QuickStartGuideProps> = ({
  onDismiss,
  onCreateContract
}) => {
  const { t } = useTranslation('msp/contracts');
  const [isExpanded, setIsExpanded] = useState(false);

  if (!isExpanded) {
    return (
      <Card className="p-card bg-gradient-to-r from-blue-50 to-[rgb(var(--color-primary-50))] border-blue-200">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-toolbar">
            <PlayCircle className="h-5 w-5 text-blue-600" />
            <span className="font-semibold text-[rgb(var(--color-text-900))]">
              {t('quickStart.title', { defaultValue: 'Quick start guide' })}
            </span>
            <Badge variant="info">
              {t('quickStart.badge.new', { defaultValue: 'New' })}
            </Badge>
          </div>
          <Button
            id="quickstart-show-guide"
            variant="ghost"
            size="sm"
            onClick={() => setIsExpanded(true)}
            className="text-blue-600 hover:text-blue-700"
          >
            {t('quickStart.actions.showGuide', { defaultValue: 'Show guide' })}
          </Button>
        </div>
      </Card>
    );
  }

  return (
    <Card className="p-card bg-gradient-to-r from-blue-50 to-[rgb(var(--color-primary-50))] border-blue-200">
      <div className="flex items-start justify-between mb-head">
        <div className="flex items-center gap-toolbar">
          <PlayCircle className="h-6 w-6 text-blue-600" />
          <div>
            <h3 className="text-lg font-semibold text-[rgb(var(--color-text-900))]">
              {t('quickStart.title', { defaultValue: 'Quick start guide' })}
            </h3>
            <p className="text-sm text-muted-foreground">
              {t('quickStart.subtitle', { defaultValue: 'Learn how to create and manage contracts' })}
            </p>
          </div>
          <Badge variant="info">
            {t('quickStart.badge.new', { defaultValue: 'New' })}
          </Badge>
        </div>
        <div className="flex items-center gap-toolbar">
            <Button
              id="quickstart-minimize"
              variant="ghost"
              size="sm"
              onClick={() => setIsExpanded(false)}
              className="text-muted-foreground"
            >
              {t('quickStart.actions.minimize', { defaultValue: 'Minimize' })}
            </Button>
          {onDismiss && (
            <Button
              id="quickstart-dismiss"
              variant="ghost"
              size="icon"
              onClick={onDismiss}
              className="text-muted-foreground"
              aria-label={t('quickStart.actions.dismiss', { defaultValue: 'Dismiss' })}
              title={t('quickStart.actions.dismiss', { defaultValue: 'Dismiss' })}
            >
              <X className="h-4 w-4" />
            </Button>
          )}
        </div>
      </div>

      <div className="space-y-field">
        {/* Step 1 */}
        <div className="flex gap-toolbar">
          <div className="flex-shrink-0">
            <div className="w-control h-control rounded-full bg-blue-100 flex items-center justify-center">
              <span className="text-blue-700 font-semibold">1</span>
            </div>
          </div>
          <div className="flex-1">
            <h4 className="font-semibold text-[rgb(var(--color-text-900))] mb-title">
              {t('quickStart.steps.createContract.title', { defaultValue: 'Create a contract' })}
            </h4>
            <p className="text-sm text-muted-foreground mb-head">
              {t('quickStart.steps.createContract.description', {
                defaultValue: 'Click "New contract" to start the wizard. Choose a client and name your contract.',
              })}
            </p>
            <div className="flex items-center gap-toolbar">
              <FileText className="h-4 w-4 text-muted-foreground" />
              <span className="text-xs text-muted-foreground">
                {t('quickStart.steps.createContract.requiredFields', {
                  defaultValue: 'Required: Client, Contract name, Start date',
                })}
              </span>
            </div>
          </div>
        </div>

        {/* Step 2 */}
        <div className="flex gap-toolbar">
          <div className="flex-shrink-0">
            <div className="w-control h-control rounded-full bg-green-100 flex items-center justify-center">
              <span className="text-green-700 font-semibold">2</span>
            </div>
          </div>
          <div className="flex-1">
            <h4 className="font-semibold text-[rgb(var(--color-text-900))] mb-title">
              {t('quickStart.steps.configureBilling.title', { defaultValue: 'Configure billing' })}
            </h4>
            <p className="text-sm text-muted-foreground mb-head">
              {t('quickStart.steps.configureBilling.description', {
                defaultValue: 'Choose your billing model(s). You can combine multiple types:',
              })}
            </p>
            <div className="space-y-head ml-toolbar">
              <div className="flex items-center gap-toolbar">
                <Coins className="h-4 w-4 text-green-600" />
                <span className="text-sm text-[rgb(var(--color-text-700))]">
                  <strong>{t('quickStart.billingModels.fixedFee.label', { defaultValue: 'Fixed fee:' })}</strong>{' '}
                  {t('quickStart.billingModels.fixedFee.description', { defaultValue: 'Same price every month' })}
                </span>
              </div>
              <div className="flex items-center gap-toolbar">
                <Clock className="h-4 w-4 text-purple-600" />
                <span className="text-sm text-[rgb(var(--color-text-700))]">
                  <strong>{t('quickStart.billingModels.hourly.label', { defaultValue: 'Hourly:' })}</strong>{' '}
                  {t('quickStart.billingModels.hourly.description', { defaultValue: 'Bill by time tracked' })}
                </span>
              </div>
              <div className="flex items-center gap-toolbar">
                <Droplet className="h-4 w-4 text-blue-600" />
                <span className="text-sm text-[rgb(var(--color-text-700))]">
                  <strong>{t('quickStart.billingModels.bucketHours.label', { defaultValue: 'Bucket hours:' })}</strong>{' '}
                  {t('quickStart.billingModels.bucketHours.description', { defaultValue: 'Prepaid hours + overage' })}
                </span>
              </div>
              <div className="flex items-center gap-toolbar">
                <Activity className="h-4 w-4 text-orange-600" />
                <span className="text-sm text-[rgb(var(--color-text-700))]">
                  <strong>{t('quickStart.billingModels.usageBased.label', { defaultValue: 'Usage-based:' })}</strong>{' '}
                  {t('quickStart.billingModels.usageBased.description', { defaultValue: 'Bill by consumption/usage' })}
                </span>
              </div>
            </div>
          </div>
        </div>

        {/* Step 3 */}
        <div className="flex gap-toolbar">
          <div className="flex-shrink-0">
            <div className="w-control h-control rounded-full bg-purple-100 flex items-center justify-center">
              <span className="text-purple-700 font-semibold">3</span>
            </div>
          </div>
          <div className="flex-1">
            <h4 className="font-semibold text-[rgb(var(--color-text-900))] mb-title">
              {t('quickStart.steps.reviewCreate.title', { defaultValue: 'Review & create' })}
            </h4>
            <p className="text-sm text-muted-foreground mb-head">
              {t('quickStart.steps.reviewCreate.description', {
                defaultValue: 'Double-check everything before creating. You can always edit later.',
              })}
            </p>
            <div className="flex items-center gap-toolbar">
              <CheckCircle className="h-4 w-4 text-muted-foreground" />
              <span className="text-xs text-muted-foreground">
                {t('quickStart.steps.reviewCreate.tip', {
                  defaultValue: 'Tip: At least one service line is required',
                })}
              </span>
            </div>
          </div>
        </div>

        {/* Best Practices */}
        <div className="mt-block pt-block border-t border-blue-200">
          <h4 className="font-semibold text-[rgb(var(--color-text-900))] mb-head flex items-center gap-toolbar">
            <CheckCircle className="h-4 w-4 text-blue-600" />
            {t('quickStart.bestPractices.title', { defaultValue: 'Best practices' })}
          </h4>
          <ul className="space-y-fact ml-indent text-sm text-muted-foreground">
            <li className="list-disc">
              {t('quickStart.bestPractices.items.clearNames', {
                defaultValue: 'Use clear, descriptive contract names (e.g., "Acme Corp - MSP services Q4 2024")',
              })}
            </li>
            <li className="list-disc">
              {t('quickStart.bestPractices.items.partialPeriodAdjustment', {
                defaultValue: 'Use partial-period adjustment when contract dates cover only part of a service period',
              })}
            </li>
            <li className="list-disc">
              {t('quickStart.bestPractices.items.endDates', {
                defaultValue: 'Set end dates for fixed-term contracts to track renewal dates',
              })}
            </li>
            <li className="list-disc">
              {t('quickStart.bestPractices.items.poNumbers', {
                defaultValue: 'Add PO numbers when required by client procurement policies',
              })}
            </li>
          </ul>
        </div>

        {/* Action Button */}
        {onCreateContract && (
          <div className="mt-field pt-block border-t border-blue-200">
            <CreateButton
              id="quickstart-create-contract"
              onClick={onCreateContract}
              className="w-full bg-blue-600 hover:bg-blue-700"
              label={t('contractsList.actions.createContract', { defaultValue: 'New contract' })}
            />
          </div>
        )}
      </div>
    </Card>
  );
};
