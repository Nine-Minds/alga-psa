'use client';

import React from 'react';
import { useFeatureFlag } from '@alga-psa/ui/hooks';
import ClientCreditCard from './ClientCreditCard';
import CreditsSummaryCard from './CreditsSummaryCard';
import type { CreditFormatters } from './ClientCreditEventList';

/** The `alga-pay` credit card, or today's card while the flag is off, unresolved or failed. */
export default function PortalCreditCard(props: CreditFormatters) {
  const flag = useFeatureFlag('alga-pay', { defaultValue: false });
  return flag.resolved && !flag.error && flag.enabled
    ? <ClientCreditCard {...props} />
    : <CreditsSummaryCard {...props} />;
}
