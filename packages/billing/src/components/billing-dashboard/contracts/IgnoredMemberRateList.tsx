'use client';

import React from 'react';
import type { IgnoredBundledServiceRate } from '@alga-psa/shared/billingClients/bundledServiceRateError';

interface IgnoredMemberRateListProps {
  rates: readonly IgnoredBundledServiceRate[];
  /** Formats cents in the contract's currency. */
  formatCents: (cents: number) => string;
}

/** The services holding a price billing ignores, with what each one stores. */
export function IgnoredMemberRateList({ rates, formatCents }: IgnoredMemberRateListProps) {
  return (
    <ul className="list-inside list-disc">
      {rates.map((rate) => {
        // The two columns can disagree; show both so nothing is cleared unseen.
        const stored = [...new Set([rate.configRateCents, rate.membershipRateCents])]
          .filter((cents): cents is number => cents !== null);
        return (
          <li key={rate.configId}>
            {rate.serviceName}: {stored.map(formatCents).join(' / ')}
          </li>
        );
      })}
    </ul>
  );
}
