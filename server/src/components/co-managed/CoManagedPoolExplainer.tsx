'use client';

import React from 'react';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';

const STEPS = ['buy', 'enable', 'signIn'] as const;

/**
 * What co-managed IT is and who needs a seat, for an administrator buying for the first time. Pure
 * content with no state: a surface composes it beside the quantity control (the sponsor overview does;
 * Account Management does not).
 */
export default function CoManagedPoolExplainer() {
  const { t } = useTranslation('msp/licensing');
  return (
    <div id="co-managed-seat-explainer" className="space-y-block">
      <h3 className="text-lg font-semibold text-[rgb(var(--color-text-900))]">{t('coManaged.howItWorks.title')}</h3>
      <ol className="space-y-block">
        {STEPS.map((step, index) => (
          <li key={step} className="flex gap-toolbar">
            <span aria-hidden="true" className="flex h-control-xs w-control-xs flex-none items-center justify-center rounded-full chip-primary text-sm font-semibold">{index + 1}</span>
            <div>
              <p className="font-semibold text-[rgb(var(--color-text-900))]">{t(`coManaged.howItWorks.${step}.title`)}</p>
              <p className="text-sm text-[rgb(var(--color-text-600))]">{t(`coManaged.howItWorks.${step}.body`)}</p>
            </div>
          </li>
        ))}
      </ol>
      <p className="border-t border-[rgb(var(--color-border-100))] pt-block text-sm text-[rgb(var(--color-text-600))]">
        <strong className="font-semibold text-[rgb(var(--color-text-900))]">{t('coManaged.whoNeedsSeat.label')}</strong>{' '}
        {t('coManaged.whoNeedsSeat.answer')}
      </p>
    </div>
  );
}
