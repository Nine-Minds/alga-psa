'use client';

import React, { useEffect, useState } from 'react';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { isActionMessageError, isActionPermissionError } from '@alga-psa/ui/lib/errorHandling';
import {
  listContractCadenceFrequencyMismatches,
  type ContractCadenceFrequencyMismatch,
} from '@alga-psa/billing/actions/contractCadenceFrequencyAudit';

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
  const [rows, setRows] = useState<ContractCadenceFrequencyMismatch[]>([]);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const result = await listContractCadenceFrequencyMismatches();
        if (cancelled || isActionMessageError(result) || isActionPermissionError(result)) return;
        setRows(result);
      } catch (error) {
        // A failed audit must never take the dashboard down with it.
        console.error('Failed to load the contract cadence frequency audit', error);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  if (rows.length === 0) return null;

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
            count: rows.length,
            defaultValue:
              "{{count}} contract line(s) invoice on their client's billing schedule but state a different billing frequency. Each bills its full rate once per client billing period. Open the contract line and either bill it on the contract's own schedule or confirm the rate per client period.",
          })}
        </p>
        <ul className="mt-1 list-disc space-y-0.5 pl-5 text-sm">
          {rows.slice(0, PREVIEW_ROWS).map((row) => (
            <li key={row.contractLineId}>
              {t('cadenceFrequencyAudit.row', {
                client: row.clientName ?? '',
                contract: row.contractName ?? '',
                line: row.contractLineName ?? '',
                frequency: row.authoredFrequency,
                cycle: row.clientBillingCycle,
                defaultValue:
                  '{{client}} — {{contract}} / {{line}}: authored {{frequency}}, bills every {{cycle}}',
              })}
            </li>
          ))}
          {rows.length > PREVIEW_ROWS ? (
            <li>
              {t('cadenceFrequencyAudit.more', {
                count: rows.length - PREVIEW_ROWS,
                defaultValue: 'and {{count}} more',
              })}
            </li>
          ) : null}
        </ul>
      </AlertDescription>
    </Alert>
  );
}
