'use client';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Alert, AlertDescription, AlertTitle } from '@alga-psa/ui/components/Alert';
import { Button } from '@alga-psa/ui/components/Button';
import { ConfirmationDialog } from '@alga-psa/ui/components/ConfirmationDialog';
import { DataTable } from '@alga-psa/ui/components/DataTable';
import { useCurrencyFormat } from '@alga-psa/ui/lib';
import { getErrorMessage, isActionMessageError, isActionPermissionError } from '@alga-psa/ui/lib/errorHandling';
import { useFormatters, useTranslation } from '@alga-psa/ui/lib/i18n/client';
import {
  getHeldEndedContractPeriods,
  leaveHeldEndedContractPeriodUnbilledAction,
  releaseHeldEndedContractPeriodAction,
  type HeldEndedContractPeriodRow,
} from '../../actions/endedContractHoldActions';

interface EndedContractHeldPeriodsProps {
  refreshTrigger?: number;
  /** A released period is due again; the ready list must reload. */
  onReleased: () => void;
}

/**
 * Final periods of contracts that had ended before they could be invoiced.
 * Nothing bills them until someone here says so.
 */
export function EndedContractHeldPeriods({ refreshTrigger, onReleased }: EndedContractHeldPeriodsProps) {
  const { t } = useTranslation('msp/invoicing');
  const { formatDate } = useFormatters();
  const { money } = useCurrencyFormat();
  const [rows, setRows] = useState<HeldEndedContractPeriodRow[]>([]);
  const [canDecide, setCanDecide] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [writeOff, setWriteOff] = useState<HeldEndedContractPeriodRow | null>(null);
  const [error, setError] = useState<string | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const load = useCallback(async () => {
    try {
      const view = await getHeldEndedContractPeriods();
      if (!mountedRef.current) return;
      // No permission to view service periods: no panel.
      if (!view || isActionPermissionError(view)) return setRows([]);
      setRows(view.rows);
      setCanDecide(view.canDecide);
    } catch (loadError) {
      if (!mountedRef.current) return;
      console.error('Error loading held final periods:', loadError);
      setError(t('automaticInvoices.endedContractHold.errors.load', {
        defaultValue: 'Failed to load the held periods of ended contracts. Please refresh the page.',
      }));
    }
  }, [t]);

  useEffect(() => {
    void load();
  }, [load, refreshTrigger]);

  const decide = async (row: HeldEndedContractPeriodRow, release: boolean) => {
    setBusyId(row.recordId);
    setError(null);
    try {
      const result = release
        ? await releaseHeldEndedContractPeriodAction(row.recordId)
        : await leaveHeldEndedContractPeriodUnbilledAction(row.recordId);
      if (!mountedRef.current) return;
      if (isActionMessageError(result) || isActionPermissionError(result)) {
        setError(getErrorMessage(result));
      } else if (release) {
        onReleased();
      }
      await load();
    } catch (decideError) {
      if (!mountedRef.current) return;
      console.error('Error deciding on a held final period:', decideError);
      setError(t('automaticInvoices.endedContractHold.errors.save', {
        defaultValue: 'Failed to save the decision. Please try again.',
      }));
    } finally {
      if (mountedRef.current) setBusyId(null);
    }
  };

  if (rows.length === 0 && !error) return null;

  const date = (value: string) => formatDate(value, { timeZone: 'UTC', year: 'numeric', month: 'short', day: 'numeric' });
  // Periods are stored half-open; people read the last covered day.
  const lastDay = (exclusiveEnd: string) =>
    new Date(Date.parse(`${exclusiveEnd}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
  const period = (row: HeldEndedContractPeriodRow) => `${date(row.periodStart)} – ${date(lastDay(row.periodEnd))}`;

  return (
    <>
      <Alert variant="warning" className="mb-block" data-testid="ended-contract-held-periods">
        <AlertTitle>
          {t('automaticInvoices.endedContractHold.title', { defaultValue: 'On hold: final periods of ended contracts' })}
        </AlertTitle>
        <AlertDescription className="space-y-block">
          <p className="text-muted-foreground">
            {t('automaticInvoices.endedContractHold.description', {
              defaultValue: 'These contracts ended before their last period was invoiced. Release a period to include it in normal invoice generation, or leave it unbilled.',
            })}
          </p>
          {error ? <Alert variant="destructive"><AlertDescription>{error}</AlertDescription></Alert> : null}
          <DataTable
            id="ended-contract-held-periods-table"
            data={rows}
            columns={[
              {
                title: t('automaticInvoices.endedContractHold.columns.client', { defaultValue: 'Client' }),
                dataIndex: 'clientName',
                kind: 'name',
              },
              {
                title: t('automaticInvoices.endedContractHold.columns.contract', { defaultValue: 'Contract' }),
                dataIndex: 'contractName',
                kind: 'text',
                keep: 2,
                render: (value, record: HeldEndedContractPeriodRow) => `${value} · ${record.contractLineName}`,
              },
              {
                title: t('automaticInvoices.endedContractHold.columns.period', { defaultValue: 'Period' }),
                dataIndex: 'periodStart',
                kind: 'text',
                keep: 1,
                render: (_value, record: HeldEndedContractPeriodRow) => period(record),
              },
              {
                title: t('automaticInvoices.endedContractHold.columns.estimate', { defaultValue: 'Estimate before tax' }),
                dataIndex: 'estimateCents',
                kind: 'number',
                keep: 3,
                render: (value, record: HeldEndedContractPeriodRow) =>
                  typeof value === 'number'
                    ? money(value, record.currencyCode ?? undefined)
                    : t('automaticInvoices.endedContractHold.calculatedAtGeneration', { defaultValue: 'Calculated at generation' }),
              },
              {
                title: t('automaticInvoices.endedContractHold.columns.actions', { defaultValue: 'Actions' }),
                dataIndex: 'recordId',
                kind: 'actions',
                sortable: false,
                render: (_value, record: HeldEndedContractPeriodRow) => !canDecide ? null : (
                  <div className="flex flex-wrap items-center gap-toolbar">
                    <Button
                      id={`release-held-period-${record.recordId}`}
                      size="sm"
                      variant="outline"
                      disabled={busyId !== null || !record.isLive}
                      title={record.isLive ? undefined : t('automaticInvoices.endedContractHold.errors.inactive', {
                        defaultValue: 'This contract or contract line is switched off, so the period cannot be invoiced. Activate it first.',
                      })}
                      onClick={() => void decide(record, true)}
                    >
                      {t('automaticInvoices.endedContractHold.release', { defaultValue: 'Release' })}
                    </Button>
                    <Button
                      id={`leave-unbilled-held-period-${record.recordId}`}
                      size="sm"
                      variant="ghost"
                      disabled={busyId !== null}
                      onClick={() => setWriteOff(record)}
                    >
                      {t('automaticInvoices.endedContractHold.leaveUnbilled', { defaultValue: 'Leave unbilled' })}
                    </Button>
                  </div>
                ),
              },
            ]}
          />
        </AlertDescription>
      </Alert>
      <ConfirmationDialog
        id="leave-unbilled-held-period-confirm"
        isOpen={writeOff !== null}
        onClose={() => setWriteOff(null)}
        onConfirm={async () => {
          const row = writeOff;
          setWriteOff(null);
          if (row) await decide(row, false);
        }}
        title={t('automaticInvoices.endedContractHold.confirm.title', { defaultValue: 'Leave this period unbilled?' })}
        message={t('automaticInvoices.endedContractHold.confirm.message', {
          defaultValue: '{{client}}, {{period}} will not be invoiced. You cannot undo this here.',
          client: writeOff?.clientName ?? '',
          period: writeOff ? period(writeOff) : '',
        })}
        confirmLabel={t('automaticInvoices.endedContractHold.leaveUnbilled', { defaultValue: 'Leave unbilled' })}
      />
    </>
  );
}

export default EndedContractHeldPeriods;
