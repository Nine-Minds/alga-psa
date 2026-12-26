'use client';

import React from 'react';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import BackNav from '@alga-psa/ui/components/BackNav';
import { Button } from '@alga-psa/ui/components/Button';
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from '@alga-psa/ui/components/Card';
import { Checkbox } from '@alga-psa/ui/components/Checkbox';
import { DatePicker } from '@alga-psa/ui/components/DatePicker';
import { dateFromString, dateToString } from '@alga-psa/ui/lib/dateInput';
import { Label } from '@alga-psa/ui/components/Label';
import { Switch } from '@alga-psa/ui/components/Switch';
import { useFeatureFlag } from '@alga-psa/ui/hooks';
import { QboCustomerMappingPanel } from './QboCustomerMappingPanel';
import { QboItemImportStep } from './QboItemImportStep';
import { useFormatters, useTranslation } from '@alga-psa/ui/lib/i18n/client';
import {
  getHistoricalInvoiceMatches,
  bulkLinkHistoricalInvoices,
  backfillPaymentsForLinkedInvoices,
  completeOnboardingWizard,
  getOnboardingWizardState,
  type HistMatch,
} from '../../actions/qboOnboardingActions';

// ─── Stepper ──────────────────────────────────────────────────────────────────

// The Products & Services step is flag-gated ('qbo-item-import'); the step
// list is computed per render so completed wizards are unaffected either way.
type StepKey = 'customers' | 'history' | 'items' | 'golive';

const BASE_STEPS: StepKey[] = ['customers', 'history', 'golive'];

function useWizardSteps(): StepKey[] {
  const flag = useFeatureFlag('qbo-item-import');
  const itemImportEnabled = typeof flag === 'boolean' ? flag : Boolean(flag?.enabled);
  if (!itemImportEnabled) return BASE_STEPS;
  // Between customer mapping / history and the go-live cutoff.
  return [BASE_STEPS[0], BASE_STEPS[1], 'items', BASE_STEPS[2]];
}

type Step = number;

function StepIndicator({ step, current, label }: { step: number; current: Step; label: string }) {
  const isCompleted = step < current;
  const isCurrent = step === current;
  return (
    <div className="flex items-center gap-2">
      <div
        className={[
          'flex h-7 w-7 items-center justify-center rounded-full text-xs font-semibold',
          isCompleted ? 'bg-primary text-primary-foreground' : '',
          isCurrent ? 'ring-2 ring-primary bg-primary/10 text-primary' : '',
          !isCompleted && !isCurrent ? 'bg-muted text-muted-foreground' : '',
        ].join(' ')}
      >
        {step + 1}
      </div>
      <span
        className={[
          'text-sm',
          isCurrent ? 'font-semibold text-foreground' : 'text-muted-foreground',
        ].join(' ')}
      >
        {label}
      </span>
    </div>
  );
}

// ─── Step 1: Customers ────────────────────────────────────────────────────────

function StepCustomers() {
  const { t } = useTranslation('msp/integrations');
  return (
    <div id="qbo-wizard-step-0" className="space-y-4">
      <p className="text-sm text-muted-foreground">
        {t('integrations.qbo.onboardingWizard.customers.description', {
          defaultValue: 'Review and link your Alga clients to their QuickBooks counterparts. Exact matches can be accepted in bulk; fuzzy matches need individual confirmation; everything else can be linked manually or created in QuickBooks on demand.',
        })}
      </p>
      <QboCustomerMappingPanel />
    </div>
  );
}

// ─── Step 2: History ──────────────────────────────────────────────────────────

function StepHistory() {
  const { t } = useTranslation('msp/integrations');
  const { t: tCommon } = useTranslation('common');
  const { formatNumber } = useFormatters();
  // Keyed by the reason codes the historical invoice matcher returns.
  const reasonLabels: Record<string, string> = {
    doc_number_collision: t('integrations.qbo.onboardingWizard.history.reasons.docNumberCollision', { defaultValue: 'Several QuickBooks invoices use this number' }),
    total_mismatch: t('integrations.qbo.onboardingWizard.history.reasons.totalMismatch', { defaultValue: 'Totals do not match' }),
    customer_mismatch: t('integrations.qbo.onboardingWizard.history.reasons.customerMismatch', { defaultValue: 'Customers do not match' }),
    other: t('integrations.qbo.onboardingWizard.history.reasons.other', { defaultValue: 'Needs a manual check' }),
  };
  const [windowStart, setWindowStart] = React.useState('');
  const [fetching, setFetching] = React.useState(false);
  const [matches, setMatches] = React.useState<{
    confident: HistMatch[];
    review: Array<HistMatch & { reason: string }>;
  } | null>(null);
  const [fetchError, setFetchError] = React.useState<string | null>(null);

  const [linking, setLinking] = React.useState(false);
  const [linked, setLinked] = React.useState<number | null>(null);
  const [linkedIds, setLinkedIds] = React.useState<string[]>([]);

  const [backfill, setBackfill] = React.useState(true);
  const [backfilling, setBackfilling] = React.useState(false);
  const [backfillResult, setBackfillResult] = React.useState<{
    processed: number;
    paymentsApplied: number;
    skippedPaid: number;
    errors: number;
  } | null>(null);
  const [backfillError, setBackfillError] = React.useState<string | null>(null);

  const handleFetch = async () => {
    setFetching(true);
    setFetchError(null);
    setMatches(null);
    setLinked(null);
    setLinkedIds([]);
    setBackfillResult(null);
    setBackfillError(null);
    try {
      const result = await getHistoricalInvoiceMatches(
        windowStart ? { windowStart } : undefined
      );
      setMatches(result);
    } catch (err) {
      setFetchError(err instanceof Error ? err.message : t('integrations.qbo.onboardingWizard.history.errors.loadFailed', {
        defaultValue: 'Failed to load historical matches.',
      }));
    } finally {
      setFetching(false);
    }
  };

  const handleLinkAll = async () => {
    if (!matches || matches.confident.length === 0) return;
    setLinking(true);
    try {
      const result = await bulkLinkHistoricalInvoices(matches.confident);
      const ids = matches.confident.map((m) => m.invoiceId);
      setLinked(result.linked);
      setLinkedIds(ids);

      if (backfill && ids.length > 0) {
        setBackfilling(true);
        try {
          const bf = await backfillPaymentsForLinkedInvoices(ids);
          setBackfillResult(bf);
        } catch (err) {
          setBackfillError(err instanceof Error ? err.message : t('integrations.qbo.onboardingWizard.history.errors.backfillFailed', {
            defaultValue: 'Backfill failed.',
          }));
        } finally {
          setBackfilling(false);
        }
      }
    } catch (err) {
      setFetchError(err instanceof Error ? err.message : t('integrations.qbo.onboardingWizard.history.errors.linkFailed', {
        defaultValue: 'Failed to link invoices.',
      }));
    } finally {
      setLinking(false);
    }
  };

  return (
    <div id="qbo-wizard-step-1" className="space-y-4">
      <p className="text-sm text-muted-foreground">
        {t('integrations.qbo.onboardingWizard.history.description', {
          defaultValue: 'Match historical QuickBooks invoices to Alga invoices by document number and total. Matched invoices are linked — not exported — so your books stay clean. Zero matches is a normal outcome if your Alga invoice numbers differ from QuickBooks.',
        })}
      </p>

      <div className="flex items-end gap-3">
        <div className="flex flex-col gap-1">
          <Label htmlFor="qbo-history-window-start" className="text-xs">
            {t('integrations.qbo.onboardingWizard.history.windowStart', {
              defaultValue: 'History window start (optional)',
            })}
          </Label>
          <DatePicker
            id="qbo-history-window-start"
            label={t('integrations.qbo.onboardingWizard.history.windowStart', {
              defaultValue: 'History window start (optional)',
            })}
            placeholder={t('integrations.qbo.onboardingWizard.history.windowStart', {
              defaultValue: 'History window start (optional)',
            })}
            clearable
            className="w-44"
            value={dateFromString(windowStart)}
            onChange={(date) => setWindowStart(dateToString(date))}
          />
        </div>
        <Button id="qbo-history-load" type="button" variant="outline" disabled={fetching} onClick={() => void handleFetch()}>
          {fetching ? tCommon('status.loading', { defaultValue: 'Loading...' }) : matches === null ? t('integrations.qbo.onboardingWizard.history.load', {
            defaultValue: 'Load matches',
          }) : t('integrations.qbo.onboardingWizard.history.reload', {
            defaultValue: 'Reload',
          })}
        </Button>
      </div>

      {fetchError && (
        <Alert variant="destructive">
          <AlertDescription>{fetchError}</AlertDescription>
        </Alert>
      )}

      {matches !== null && (
        <div className="space-y-4">
          {/* Confident matches */}
          <div className="rounded-lg border p-4 space-y-3">
            <div className="flex items-center justify-between">
              <h4 className="text-sm font-semibold">
                {t('integrations.qbo.onboardingWizard.history.confidentTitle', {
                  count: matches.confident.length,
                  defaultValue: 'Confident matches ({{count}})',
                })}
              </h4>
              {linked !== null ? (
                <span className="text-xs text-muted-foreground">
                  {t('integrations.qbo.onboardingWizard.history.linked', {
                    count: linked,
                    defaultValue_one: 'Linked {{count}} invoice',
                    defaultValue_other: 'Linked {{count}} invoices',
                  })}
                </span>
              ) : (
                matches.confident.length > 0 && (
                  <Button
                    id="qbo-history-link-all"
                    type="button"
                    size="sm"
                    disabled={linking}
                    onClick={() => void handleLinkAll()}
                  >
                    {linking ? t('integrations.qbo.onboardingWizard.history.linking', {
                      defaultValue: 'Linking…',
                    }) : t('integrations.qbo.onboardingWizard.history.linkAll', {
                      count: matches.confident.length,
                      defaultValue: 'Link all {{count}}',
                    })}
                  </Button>
                )
              )}
            </div>

            {matches.confident.length === 0 ? (
              <p className="text-sm text-muted-foreground">
                {t('integrations.qbo.onboardingWizard.history.noConfident', {
                  defaultValue: 'No confident matches found. This is normal if invoice numbers differ between Alga and QuickBooks.',
                })}
              </p>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-xs">
                  <thead>
                    <tr className="border-b text-muted-foreground">
                      <th className="pb-1 pr-3 text-left font-medium">
                        {t('integrations.qbo.onboardingWizard.history.columns.algaNumber', { defaultValue: 'Alga #' })}
                      </th>
                      <th className="pb-1 pr-3 text-left font-medium">
                        {t('integrations.qbo.onboardingWizard.history.columns.qboNumber', {
                          defaultValue: 'QBO doc #',
                        })}
                      </th>
                      <th className="pb-1 text-right font-medium">
                        {t('integrations.qbo.onboardingWizard.history.columns.total', { defaultValue: 'Total' })}
                      </th>
                    </tr>
                  </thead>
                  <tbody className="divide-y">
                    {matches.confident.map((m) => (
                      <tr key={m.invoiceId}>
                        <td className="py-1 pr-3">{m.invoiceNumber}</td>
                        <td className="py-1 pr-3">{m.externalDocNumber}</td>
                        <td className="py-1 text-right">{formatNumber(Number(m.invoiceTotal) / 100, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}

            {matches.confident.length > 0 && linked === null && (
              <div className="flex items-center gap-2 pt-1">
                <Checkbox
                  id="qbo-history-backfill"
                  checked={backfill}
                  onChange={(e) => setBackfill(e.target.checked)}
                />
                <Label htmlFor="qbo-history-backfill" className="text-sm cursor-pointer">
                  {t('integrations.qbo.onboardingWizard.history.backfillLabel', {
                    defaultValue: 'Backfill payment status for linked invoices (recommended)',
                  })}
                </Label>
              </div>
            )}
          </div>

          {/* Backfill result */}
          {backfilling && (
            <Alert variant="info">
              <AlertDescription>
                {t('integrations.qbo.onboardingWizard.history.backfilling', {
                  defaultValue: 'Backfilling payment status…',
                })}
              </AlertDescription>
            </Alert>
          )}
          {backfillResult && (
            <Alert variant="success">
              <AlertDescription>
                {t('integrations.qbo.onboardingWizard.history.backfillComplete', {
                  applied: backfillResult.paymentsApplied, alreadyPaid: backfillResult.skippedPaid, count: backfillResult.errors,
                  defaultValue_one: 'Payment backfill complete: {{applied}} applied, {{alreadyPaid}} already paid, {{count}} error.',
                  defaultValue_other: 'Payment backfill complete: {{applied}} applied, {{alreadyPaid}} already paid, {{count}} errors.',
                })}
              </AlertDescription>
            </Alert>
          )}
          {backfillError && (
            <Alert variant="destructive">
              <AlertDescription>{backfillError}</AlertDescription>
            </Alert>
          )}

          {/* Review list */}
          {matches.review.length > 0 && (
            <div className="rounded-lg border p-4 space-y-2">
              <h4 className="text-sm font-semibold">
                {t('integrations.qbo.onboardingWizard.history.reviewTitle', {
                  count: matches.review.length,
                  defaultValue: 'Needs review ({{count}}) — not auto-linked',
                })}
              </h4>
              <p className="text-xs text-muted-foreground">
                {t('integrations.qbo.onboardingWizard.history.reviewDescription', {
                  defaultValue: 'These candidates have ambiguous matches. Review them manually in QuickBooks.',
                })}
              </p>
              <div className="overflow-x-auto">
                <table className="w-full text-xs">
                  <thead>
                    <tr className="border-b text-muted-foreground">
                      <th className="pb-1 pr-3 text-left font-medium">
                        {t('integrations.qbo.onboardingWizard.history.columns.algaNumber', { defaultValue: 'Alga #' })}
                      </th>
                      <th className="pb-1 pr-3 text-left font-medium">
                        {t('integrations.qbo.onboardingWizard.history.columns.qboNumber', {
                          defaultValue: 'QBO doc #',
                        })}
                      </th>
                      <th className="pb-1 pr-3 text-left font-medium">
                        {t('integrations.qbo.onboardingWizard.history.columns.reason', { defaultValue: 'Reason' })}
                      </th>
                    </tr>
                  </thead>
                  <tbody className="divide-y">
                    {matches.review.map((m) => (
                      <tr key={`${m.invoiceId}-${m.externalId}`}>
                        <td className="py-1 pr-3">{m.invoiceNumber}</td>
                        <td className="py-1 pr-3">{m.externalDocNumber}</td>
                        <td className="py-1 pr-3 text-muted-foreground">{reasonLabels[m.reason] ?? reasonLabels.other}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

// ─── Step 3: Go-live ──────────────────────────────────────────────────────────

function todayISO(): string {
  return new Date().toISOString().slice(0, 10);
}

interface StepGoLiveProps {
  onDone: () => void;
}

function StepGoLive({ onDone }: StepGoLiveProps) {
  const { t } = useTranslation('msp/integrations');
  const { t: tCommon } = useTranslation('common');
  const [autoSyncStartDate, setAutoSyncStartDate] = React.useState(todayISO);
  // Default OFF (plan F004): going live with automatic sync must be an explicit
  // opt-in, here or on the settings health panel — never a wizard side effect.
  const [enableAutoSync, setEnableAutoSync] = React.useState(false);
  const [saving, setSaving] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  const handleFinish = async () => {
    setSaving(true);
    setError(null);
    try {
      await completeOnboardingWizard({ autoSyncStartDate, enableAutoSync });
      onDone();
    } catch (err) {
      console.error('Failed to complete QBO onboarding wizard:', err);
      setError(t('integrations.qbo.onboardingWizard.goLive.completeFailed', {
        defaultValue: 'Failed to complete wizard.',
      }));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div id="qbo-wizard-step-2" className="space-y-4">
      <p className="text-sm text-muted-foreground">
        {t('integrations.qbo.onboardingWizard.goLive.description', {
          defaultValue: 'Set a go-live cutoff date. Only invoices finalized on or after this date will be automatically exported to QuickBooks. Earlier invoices remain manual-only.',
        })}
      </p>

      {error && (
        <Alert variant="destructive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}

      <div className="grid gap-4 sm:grid-cols-2">
        <div className="space-y-2">
          <Label htmlFor="qbo-golive-date">
            {t('integrations.qbo.onboardingWizard.goLive.startDate', { defaultValue: 'Auto-sync start date' })}
          </Label>
          <DatePicker
            id="qbo-golive-date"
            label={t('integrations.qbo.onboardingWizard.goLive.startDate', { defaultValue: 'Auto-sync start date' })}
            placeholder={t('integrations.qbo.onboardingWizard.goLive.startDate', {
              defaultValue: 'Auto-sync start date',
            })}
            clearable
            className="w-full"
            value={dateFromString(autoSyncStartDate)}
            onChange={(date) => setAutoSyncStartDate(dateToString(date))}
          />
          <p className="text-xs text-muted-foreground">
            {t('integrations.qbo.onboardingWizard.goLive.startDateHelp', {
              defaultValue: 'Only invoices finalized on or after this date will auto-export.',
            })}
          </p>
        </div>

        <div className="flex flex-col gap-2 justify-center">
          <div className="flex items-center justify-between">
            <Label htmlFor="qbo-golive-autosync" className="text-sm font-medium">
              {t('integrations.qbo.onboardingWizard.goLive.enableAutoSync', { defaultValue: 'Enable automatic sync' })}
            </Label>
            <Switch
              id="qbo-golive-autosync"
              checked={enableAutoSync}
              onCheckedChange={setEnableAutoSync}
            />
          </div>
          <p className="text-xs text-muted-foreground">
            {t('integrations.qbo.onboardingWizard.goLive.enableAutoSyncHelp', {
              defaultValue: 'When enabled, invoices, payments, and credits sync with QuickBooks every 15 minutes starting now. Leave off to review settings first — you can turn it on any time from the QuickBooks settings panel.',
            })}
          </p>
        </div>
      </div>

      <div className="pt-2">
        <Button
          id="qbo-wizard-finish"
          type="button"
          disabled={saving || !autoSyncStartDate}
          onClick={() => void handleFinish()}
        >
          {saving ? tCommon('actions.saving') : t('integrations.qbo.onboardingWizard.goLive.complete', {
            defaultValue: 'Complete setup',
          })}
        </Button>
      </div>
    </div>
  );
}

// ─── Done state ───────────────────────────────────────────────────────────────

function WizardDone({ onRerun }: { onRerun: () => void }) {
  const { t } = useTranslation('msp/integrations');
  return (
    <div className="space-y-4 text-center py-8">
      <div className="text-4xl">✓</div>
      <h3 className="text-lg font-semibold">
        {t('integrations.qbo.onboardingWizard.done.title', { defaultValue: 'Setup complete' })}
      </h3>
      <p className="text-sm text-muted-foreground max-w-md mx-auto">
        {t('integrations.qbo.onboardingWizard.done.description', {
          defaultValue: 'Your QuickBooks integration is configured. Customer mappings, historical invoice links, and your go-live cutoff are all set.',
        })}
      </p>
      <Button id="qbo-wizard-rerun" type="button" variant="outline" onClick={onRerun}>
        {t('integrations.qbo.onboardingWizard.done.rerun', { defaultValue: 'Re-run wizard' })}
      </Button>
    </div>
  );
}

// ─── Main wizard ──────────────────────────────────────────────────────────────

export function QboOnboardingWizard({ back }: { back?: React.ReactNode }) {
  const { t } = useTranslation('msp/integrations');
  const { t: tCommon } = useTranslation('common');
  const steps = useWizardSteps();
  const [step, setStep] = React.useState<Step>(0);
  const [done, setDone] = React.useState(false);

  // If the flag flips mid-session and shrinks the list, stay in bounds.
  const currentStep = Math.min(step, steps.length - 1);
  const currentKey = steps[currentStep];
  const lastStep = steps.length - 1;
  const stepLabels: Record<StepKey, string> = {
    customers: t('integrations.qbo.onboardingWizard.steps.customers', { defaultValue: 'Customers' }),
    history: t('integrations.qbo.onboardingWizard.steps.history', { defaultValue: 'History' }),
    items: t('integrations.qbo.onboardingWizard.steps.items', { defaultValue: 'Products & services' }),
    golive: t('integrations.qbo.onboardingWizard.steps.goLive', { defaultValue: 'Go-live' }),
  };

  if (done) {
    return (
      <Card id="qbo-onboarding-wizard">
        <CardContent className="flex items-start gap-3 pt-6">
          {back}
          <div className="min-w-0 flex-1">
            <WizardDone onRerun={() => { setDone(false); setStep(0); }} />
          </div>
        </CardContent>
      </Card>
    );
  }

  return (
    <Card id="qbo-onboarding-wizard">
      <CardHeader>
        <div className="flex items-center gap-3">
          {back}
          <div className="min-w-0 space-y-1.5">
            <CardTitle>
              {t('integrations.qbo.onboardingWizard.title', { defaultValue: 'QuickBooks reconciliation wizard' })}
            </CardTitle>
            <CardDescription>
              {t('integrations.qbo.onboardingWizard.description', {
                defaultValue: 'Map customers, link historical invoices, and set your go-live cutoff.',
              })}
            </CardDescription>
          </div>
        </div>
      </CardHeader>

      <CardContent className="space-y-6">
        {/* Stepper */}
        <div className="flex flex-wrap items-center gap-4 border-b pb-4">
          {steps.map((stepKey, i) => (
            <React.Fragment key={stepKey}>
              <StepIndicator step={i} current={currentStep} label={stepLabels[stepKey]} />
              {i < steps.length - 1 && (
                <div className="hidden h-px flex-1 bg-border sm:block" />
              )}
            </React.Fragment>
          ))}
        </div>

        {/* Step content */}
        {currentKey === 'customers' && <StepCustomers />}
        {currentKey === 'history' && <StepHistory />}
        {currentKey === 'items' && <QboItemImportStep />}
        {currentKey === 'golive' && <StepGoLive onDone={() => setDone(true)} />}
      </CardContent>

      <CardFooter className="flex items-center justify-between gap-3">
        <Button
          id="qbo-wizard-back"
          type="button"
          variant="outline"
          disabled={currentStep === 0}
          onClick={() => setStep(Math.max(0, currentStep - 1))}
        >
          {tCommon('actions.back', { defaultValue: 'Back' })}
        </Button>

        {currentStep < lastStep ? (
          <Button
            id="qbo-wizard-next"
            type="button"
            onClick={() => setStep(Math.min(lastStep, currentStep + 1))}
          >
            {tCommon('actions.next', { defaultValue: 'Next' })}
          </Button>
        ) : null}
      </CardFooter>
    </Card>
  );
}

// ─── Entry component (used in SettingsPage via slot injection) ────────────────

export function QboOnboardingWizardEntry() {
  const { t } = useTranslation('msp/integrations');
  const { formatDate } = useFormatters();
  const [state, setState] = React.useState<{
    completedAt: string | null;
    lastRunAt: string | null;
    connected: boolean;
  } | null>(null);
  const [loading, setLoading] = React.useState(true);
  const [showWizard, setShowWizard] = React.useState(false);

  const load = React.useCallback(async () => {
    setLoading(true);
    try {
      const s = await getOnboardingWizardState();
      setState(s);
    } catch {
      // Suppress — not connected or no permission
      setState(null);
    } finally {
      setLoading(false);
    }
  }, []);

  React.useEffect(() => {
    void load();
  }, [load]);

  if (loading || !state || !state.connected) {
    return null;
  }

  if (showWizard) {
    return (
      <QboOnboardingWizard
        back={
          <BackNav
            id="qbo-wizard-entry-back"
            onBack={() => { setShowWizard(false); void load(); }}
            backTo="quickBooksSettings"
          />
        }
      />
    );
  }

  if (!state.completedAt) {
    // Never completed — prominent CTA
    return (
      <div className="rounded-lg border bg-primary/5 p-4 flex items-center justify-between gap-4">
        <div>
          <p className="text-sm font-medium">
            {t('integrations.qbo.onboardingWizard.entry.title', { defaultValue: 'Run the reconciliation wizard' })}
          </p>
          <p className="text-xs text-muted-foreground">
            {t('integrations.qbo.onboardingWizard.entry.description', {
              defaultValue: 'Map customers, link historical invoices, and set your go-live cutoff before your first sync.',
            })}
          </p>
        </div>
        <Button id="qbo-wizard-entry-run" type="button" onClick={() => setShowWizard(true)}>
          {t('integrations.qbo.onboardingWizard.entry.run', { defaultValue: 'Run setup wizard' })}
        </Button>
      </div>
    );
  }

  // Completed — subtle re-run link
  return (
    <div className="flex items-center justify-between gap-4 text-sm">
      <span className="text-muted-foreground">
        {t('integrations.qbo.onboardingWizard.entry.completed', {
          date: formatDate(state.completedAt),
          defaultValue: 'Reconciliation wizard completed {{date}}',
        })}
      </span>
      <Button id="qbo-wizard-entry-rerun" type="button" variant="ghost" size="sm" onClick={() => setShowWizard(true)}>
        {t('integrations.qbo.onboardingWizard.entry.rerun', { defaultValue: 'Re-run reconciliation wizard' })}
      </Button>
    </div>
  );
}
