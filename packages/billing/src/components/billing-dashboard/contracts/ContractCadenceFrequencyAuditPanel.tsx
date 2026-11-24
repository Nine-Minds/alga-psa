'use client';

import React, { useEffect, useState } from 'react';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { isActionMessageError, isActionPermissionError } from '@alga-psa/ui/lib/errorHandling';
import {
  listContractCadenceFrequencyMismatches,
  type ContractCadenceFrequencyMismatch,
} from '@alga-psa/billing/actions/contractCadenceFrequencyAudit';
import { useFormatClientBillingCycle } from './ClientCadenceFrequencyNotice';

const PREVIEW_ROWS = 5;

/**
 * The MSP's view of the lines this card deliberately did NOT rewrite.
 *
 * A client-cadence line whose stored `billing_frequency` is not the client's
 * billing cycle bills its full rate once per CLIENT period — a "quarterly"
 * 900.00 line on a monthly client bills 900.00 a month. Those rows are never
 * changed silently (an unrelated edit leaves them alone, and so does a client
 * cycle change), so they are listed here and resolved by an explicit choice on
 * the line itself.
 *
 * Read-only: nothing here writes.
 */
export function ContractCadenceFrequencyAuditPanel() {
  const { t } = useTranslation('msp/billing');
  const formatCadence = useFormatClientBillingCycle();
  const [rows, setRows] = useState<ContractCadenceFrequencyMismatch[]>([]);
  const [totalCount, setTotalCount] = useState(0);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        // Only the rows this panel shows: a tenant full of mismatches must not
        // ship the whole list, client names included, on every dashboard load.
        const result = await listContractCadenceFrequencyMismatches({ limit: PREVIEW_ROWS });
        if (cancelled || isActionMessageError(result) || isActionPermissionError(result)) return;
        setRows(result.mismatches);
        setTotalCount(result.totalCount);
      } catch (error) {
        // A failed audit must never take the dashboard down with it.
        console.error('Failed to load the contract cadence frequency audit', error);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  if (totalCount === 0) return null;

  return (
    <Alert variant="destructive" data-automation-id="contract-cadence-frequency-audit">
      <AlertDescription>
        <p className="font-medium">
          {t('cadenceFrequencyAudit.title', {
            defaultValue: 'Contract lines billing on a different frequency than authored',
          })}
        </p>
        <p className="text-sm">
          {t('cadenceFrequencyAudit.description', {
            count: totalCount,
            defaultValue:
              "{{count}} contract line(s) invoice on their client's billing schedule but state a different billing frequency. Each bills its full rate once per client billing period. Open the contract line and either bill it on the contract's own schedule or confirm the rate per client period.",
          })}
        </p>
        <ul className="mt-1 list-disc space-y-0.5 pl-5 text-sm">
          {rows.map((row) => (
            <li key={row.contractLineId}>
              {t('cadenceFrequencyAudit.row', {
                client: row.clientName ?? '',
                contract: row.contractName ?? '',
                line: row.contractLineName ?? '',
                // Cadence names are translated: a raw token leaves English
                // inside this sentence for every other language.
                frequency: formatCadence(row.authoredFrequency),
                cycle: formatCadence(row.clientBillingCycle),
                defaultValue:
                  '{{client}} — {{contract}} / {{line}}: authored {{frequency}}, bills every {{cycle}}',
              })}
            </li>
          ))}
          {totalCount > rows.length ? (
            <li>
              {t('cadenceFrequencyAudit.more', {
                count: totalCount - rows.length,
                defaultValue: 'and {{count}} more',
              })}
            </li>
          ) : null}
        </ul>
      </AlertDescription>
    </Alert>
  );
}
