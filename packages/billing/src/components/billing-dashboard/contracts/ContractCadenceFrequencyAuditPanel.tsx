'use client';

import React, { useEffect, useState } from 'react';
import Link from 'next/link';
import { Button } from '@alga-psa/ui/components/Button';
import { useCurrencyFormat } from '@alga-psa/ui/lib';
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
 * A client-cadence line whose stored `billing_frequency` is not the cycle it
 * bills on (the client's, or its billing profile's own) bills its full rate once
 * per period of that cycle — a "quarterly"
 * 900.00 line on a monthly client bills 900.00 a month. Those rows are never
 * changed silently (an unrelated edit leaves them alone, and so does a client
 * cycle change), so they are listed here and resolved by an explicit choice on
 * the line itself.
 *
 * A row whose line, contract or client assignment is inactive still holds the
 * mismatch but charges nobody, so it says what it WOULD bill and carries no
 * amount.
 *
 * Read-only: nothing here writes.
 */
export function ContractCadenceFrequencyAuditPanel() {
  const { t } = useTranslation('msp/billing');
  const { money } = useCurrencyFormat();
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadError, setLoadError] = useState(false);
  const [initialLoadError, setInitialLoadError] = useState(false);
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
        if (cancelled) return;
        // Not permitted to read the audit: the panel stays hidden rather than
        // telling this user about a list they may not see.
        if (isActionPermissionError(result)) return;
        // Anything else that failed is NOT "no mismatches": an empty panel would
        // claim a clean tenant on the strength of a request that never answered.
        if (isActionMessageError(result)) {
          setInitialLoadError(true);
          return;
        }
        setRows(result.mismatches);
        setTotalCount(result.totalCount);
      } catch (error) {
        // A failed audit must never take the dashboard down with it.
        console.error('Failed to load the contract cadence frequency audit', error);
        if (!cancelled) setInitialLoadError(true);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  async function loadMore() {
    setLoadingMore(true);
    setLoadError(false);
    try {
      const result = await listContractCadenceFrequencyMismatches({ limit: PREVIEW_ROWS, offset: rows.length });
      if (isActionMessageError(result) || isActionPermissionError(result)) {
        setLoadError(true);
        return;
      }
      setRows((current) => [...current, ...result.mismatches]);
      setTotalCount(result.totalCount);
    } catch {
      setLoadError(true);
    } finally {
      setLoadingMore(false);
    }
  }

  if (totalCount === 0) {
    if (!initialLoadError) return null;
    // The dashboard stays up; this says only that the audit is unknown, never
    // that the tenant is clean.
    return (
      <Alert variant="destructive" data-automation-id="contract-cadence-frequency-audit-error">
        <AlertDescription>
          <p role="alert" className="text-sm">
            {t('cadenceFrequencyAudit.initialLoadError', {
              defaultValue: 'Could not load the contract billing frequency audit. Please try again.',
            })}
          </p>
        </AlertDescription>
      </Alert>
    );
  }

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
              "{{count}} contract line(s) invoice on their client's billing schedule but state a different billing frequency. Each bills its full rate once per billing period while it is active. The period is the client's, or the billing profile's if it sets its own cycle. Open the contract line and either bill it on the contract's own schedule or confirm the rate per billing period.",
          })}
        </p>
        <ul className="mt-fact list-disc space-y-title pl-indent text-sm">
          {rows.map((row) => (
            <li key={row.contractLineId}>
              <Link href={`/msp/billing?tab=contracts&contractId=${encodeURIComponent(row.contractId)}`} className="underline">
                {t(row.isCurrentlyBilling ? 'cadenceFrequencyAudit.row' : 'cadenceFrequencyAudit.rowDormant', {
                  client: row.clientName ?? '',
                  contract: row.contractName ?? '',
                  line: row.contractLineName ?? '',
                  // Cadence names are translated: a raw token leaves English
                  // inside this sentence for every other language.
                  frequency: formatCadence(row.authoredFrequency),
                  cycle: formatCadence(row.billingCycle),
                  // Dormant configuration is not current billing: an inactive
                  // line, contract or client assignment — or one whose dates do
                  // not cover today — charges nothing, so the row says what it
                  // WOULD bill instead of what it does.
                  defaultValue: row.isCurrentlyBilling
                    ? '{{client}} — {{contract}} / {{line}}: authored {{frequency}}, bills once per {{cycle}} period'
                    : '{{client}} — {{contract}} / {{line}}: authored {{frequency}}, would bill once per {{cycle}} period',
                })}
              </Link>
              <p>
                {!row.isCurrentlyBilling
                  ? t('cadenceFrequencyAudit.amountDormant', {
                      defaultValue: 'Not billing today: the contract line, its contract or its client assignment is inactive, or its dates do not cover today. Once it is live it bills the rate once per billing period.',
                    })
                  : row.periodCents != null && row.billedMonthlyCents != null && row.authoredMonthlyCents != null
                  ? t('cadenceFrequencyAudit.amount', {
                      amount: money(row.periodCents, row.currencyCode),
                      cycle: formatCadence(row.billingCycle),
                      billedMonthly: money(row.billedMonthlyCents, row.currencyCode),
                      authoredMonthly: money(row.authoredMonthlyCents, row.currencyCode),
                      defaultValue: '{{amount}} per {{cycle}} period; monthly value {{billedMonthly}} (authored frequency: {{authoredMonthly}}/month).',
                    })
                  : t('cadenceFrequencyAudit.amountUnavailable', {
                      defaultValue: 'Per-period amount unavailable; open the contract line for rate details.',
                    })}
              </p>
            </li>
          ))}
          {totalCount > rows.length ? (
            <li>
              <Button id="contract-cadence-audit-more" variant="link" disabled={loadingMore} onClick={loadMore}>
                {t('cadenceFrequencyAudit.more', {
                  count: totalCount - rows.length,
                  defaultValue: 'and {{count}} more',
                })}
              </Button>
            </li>
          ) : null}
        </ul>
        {loadError ? <p role="alert">{t('cadenceFrequencyAudit.loadError', {
          defaultValue: 'Could not load more contract lines. Please try again.',
        })}</p> : null}
      </AlertDescription>
    </Alert>
  );
}
