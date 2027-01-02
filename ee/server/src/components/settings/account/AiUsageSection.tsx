'use client';

/**
 * AI Usage billing section (plan §5.3).
 *
 * Rendered inside the EE account/billing settings screen. Handles the full
 * add-on lifecycle: subscribe upsell, balance card (included vs top-up split,
 * cycle progress, grace + low-balance indicators), usage history (cursor
 * paginated, feature-filterable), one-time top-ups, and auto-top-up config.
 *
 * Credits are plain numbers throughout (they arrive as JSON numbers).
 */

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import toast from 'react-hot-toast';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { SettingsField, SettingsRow, SettingsSection, SettingsSections, SettingsSwitchField } from '@alga-psa/ui/components/SettingsSection';
import { Button } from '@alga-psa/ui/components/Button';
import { NumericInput } from '@alga-psa/ui/components/NumericInput';
import { numberToText, textToNumber } from '@alga-psa/ui/lib/numberText';
import { Badge } from '@alga-psa/ui/components/Badge';
import { Progress } from '@alga-psa/ui/components/Progress';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import { selectFilter } from '@alga-psa/ui/components/ListFilters';
import { ListFilterToolbar } from '@alga-psa/ui/components/ListFilterToolbar';
import { useListController } from '@alga-psa/ui/hooks/useListController';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@alga-psa/ui/components/Table';
import { RefreshCw, Sparkles, Zap, AlertTriangle } from 'lucide-react';
import { toastBillingCustomerUnverified } from '@ee/components/licensing/BillingCustomerUnverifiedNotice';
import {
  getAiAccountSummary,
  getAiUsageHistory,
  setAiAutoTopup,
  startAiAddonCheckout,
  startAiTopupCheckout,
  getAiTopupPacks,
  type AiTopupPack,
} from '../../../lib/actions/aiUsageActions';
import type {
  AiAccountSummary,
  AiAutoTopupSettings,
  AiFeature,
  AiSubscriptionStatus,
  AiUsageEvent,
} from '../../../lib/aiGateway/types';
import { subscriptionStatusLabel } from './subscriptionStatusLabel';

const AI_FEATURES: AiFeature[] = [
  'chat',
  'chat-title',
  'email-reply-ack',
  'email-rule-classifier',
  'opportunity-drafting',
  'workflow-inference',
  'inventory-classifier',
  'document-assist',
];

const USAGE_PAGE_SIZE = 25;

const compactNumberFormatter = new Intl.NumberFormat(undefined, {
  notation: 'compact',
  maximumFractionDigits: 1,
});
const fullNumberFormatter = new Intl.NumberFormat();

function formatCompact(value: number): string {
  return compactNumberFormatter.format(value);
}

function formatFull(value: number): string {
  return fullNumberFormatter.format(value);
}

type TranslateFn = ReturnType<typeof useTranslation>['t'];

// A feature this build does not know is still shown, as sent.
function featureLabel(t: TranslateFn, feature: string): string {
  const labels: Partial<Record<string, string>> = {
    chat: t('aiUsage.features.chat', { defaultValue: 'Chat' }),
    'chat-title': t('aiUsage.features.chatTitle', { defaultValue: 'Chat title' }),
    'email-reply-ack': t('aiUsage.features.emailReplyAck', { defaultValue: 'Email reply ack' }),
    'email-rule-classifier': t('aiUsage.features.emailRuleClassifier', { defaultValue: 'Email rule classifier' }),
    'opportunity-drafting': t('aiUsage.features.opportunityDrafting', { defaultValue: 'Opportunity drafting' }),
    'workflow-inference': t('aiUsage.features.workflowInference', { defaultValue: 'Workflow inference' }),
    'inventory-classifier': t('aiUsage.features.inventoryClassifier', { defaultValue: 'Inventory classifier' }),
    'document-assist': t('aiUsage.features.documentAssist', { defaultValue: 'Document assist' }),
  };
  return labels[feature] ?? feature;
}

function statusBadgeVariant(
  status: AiSubscriptionStatus,
): 'success' | 'warning' | 'error' | 'secondary' {
  switch (status) {
    case 'active':
    case 'trialing':
      return 'success';
    case 'past_due':
      return 'warning';
    case 'canceled':
    case 'unpaid':
      return 'error';
    case 'none':
    default:
      return 'secondary';
  }
}

/** Cycle progress derived from cycleStartedAt assuming a monthly reset. */
function cycleProgress(cycleStartedAt: string | null): {
  percent: number;
  resetsInDays: number | null;
} {
  if (!cycleStartedAt) {
    return { percent: 0, resetsInDays: null };
  }
  const start = new Date(cycleStartedAt).getTime();
  if (Number.isNaN(start)) {
    return { percent: 0, resetsInDays: null };
  }
  const next = new Date(start);
  next.setMonth(next.getMonth() + 1);
  const now = Date.now();
  const span = next.getTime() - start;
  const percent = span > 0 ? Math.min(Math.max(((now - start) / span) * 100, 0), 100) : 0;
  const resetsInDays = Math.max(
    0,
    Math.ceil((next.getTime() - now) / (1000 * 60 * 60 * 24)),
  );
  return { percent, resetsInDays };
}

interface AiUsageSectionProps {
  /**
   * Optional top-up pack override. When omitted, packs come from the
   * env-driven `getAiTopupPacks()` config surface.
   * TODO: remove once the gateway account payload exposes the pack catalogue.
   */
  packs?: AiTopupPack[];
}

export default function AiUsageSection({ packs: propPacks }: AiUsageSectionProps): React.JSX.Element {
  const { t } = useTranslation('msp/account');
  const { t: tLicensing } = useTranslation('msp/licensing');

  const [summary, setSummary] = useState<AiAccountSummary | null>(null);
  const [loading, setLoading] = useState(true);
  // True when the server reports the AI gateway is not configured; the section hides itself.
  const [unavailable, setUnavailable] = useState(false);
  const [subscribing, setSubscribing] = useState(false);

  const [packs, setPacks] = useState<AiTopupPack[]>(propPacks ?? []);
  const [topupPendingPriceId, setTopupPendingPriceId] = useState<string | null>(null);

  const [events, setEvents] = useState<AiUsageEvent[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [loadingUsage, setLoadingUsage] = useState(false);
  const list = useListController({
    id: 'ai-usage',
    filters: [
      selectFilter({
        key: 'feature',
        name: t('aiUsage.history.feature', { defaultValue: 'Feature' }),
        options: [
          { value: 'all', label: t('aiUsage.history.allFeatures', { defaultValue: 'All features' }) },
          ...AI_FEATURES.map((value) => ({ value, label: featureLabel(t, value) })),
        ],
        all: 'all',
      }),
    ],
    address: { prefix: 'usage.' },
  });
  const { feature } = list.query.values;

  const [autoEnabled, setAutoEnabled] = useState(false);
  const [autoThreshold, setAutoThreshold] = useState('');
  const [autoPack, setAutoPack] = useState('');
  const [savingAuto, setSavingAuto] = useState(false);

  const loadSummary = useCallback(async () => {
    try {
      const next = await getAiAccountSummary();
      if (next.status !== 'ok') {
        setUnavailable(true);
        return;
      }
      setSummary(next.data);
    } catch (error) {
      toast.error(t('aiUsage.errors.loadSummary', { defaultValue: 'Failed to load AI usage details' }));
    } finally {
      setLoading(false);
    }
  }, [t]);

  useEffect(() => {
    void loadSummary();
  }, [loadSummary]);

  // Top-up pack catalogue (env config unless overridden by prop).
  useEffect(() => {
    if (propPacks) {
      setPacks(propPacks);
      return;
    }
    getAiTopupPacks()
      .then(setPacks)
      .catch(() => setPacks([]));
  }, [propPacks]);

  // Seed auto-top-up form from the summary whenever it changes.
  useEffect(() => {
    if (!summary) {
      return;
    }
    setAutoEnabled(summary.autoTopup.enabled);
    setAutoThreshold(
      summary.autoTopup.thresholdCredits != null ? String(summary.autoTopup.thresholdCredits) : '',
    );
    setAutoPack(summary.autoTopup.packPriceId ?? '');
  }, [summary]);

  const isSubscribed = !!summary && summary.subscriptionStatus !== 'none';

  const loadUsagePage = useCallback(
    async (fromCursor: string | null, replace: boolean) => {
      setLoadingUsage(true);
      try {
        const page = await getAiUsageHistory({
          limit: USAGE_PAGE_SIZE,
          ...(feature !== 'all' ? { feature } : {}),
          ...(fromCursor ? { cursor: fromCursor } : {}),
        });
        if (page.status !== 'ok') {
          setUnavailable(true);
          return;
        }
        setEvents((prev) => (replace ? page.data.events : [...prev, ...page.data.events]));
        setCursor(page.data.nextCursor);
      } catch (error) {
        toast.error(t('aiUsage.errors.loadHistory', { defaultValue: 'Failed to load usage history' }));
      } finally {
        setLoadingUsage(false);
      }
    },
    [feature, t],
  );

  // (Re)load the first page when subscribed or when the feature filter changes.
  useEffect(() => {
    if (!isSubscribed) {
      setEvents([]);
      setCursor(null);
      return;
    }
    void loadUsagePage(null, true);
  }, [isSubscribed, loadUsagePage]);

  const handleSubscribe = useCallback(async () => {
    setSubscribing(true);
    try {
      const result = await startAiAddonCheckout();
      if (result.status === 'refused') {
        toastBillingCustomerUnverified(tLicensing);
        setSubscribing(false);
        return;
      }
      if (result.status !== 'ok') {
        setUnavailable(true);
        setSubscribing(false);
        return;
      }
      window.location.href = result.data.checkoutUrl;
    } catch (error) {
      toast.error(t('aiUsage.errors.subscribe', { defaultValue: 'Failed to start checkout' }));
      setSubscribing(false);
    }
  }, [t, tLicensing]);

  const handleTopup = useCallback(
    async (priceId: string) => {
      setTopupPendingPriceId(priceId);
      try {
        const result = await startAiTopupCheckout(priceId);
        if (result.status === 'refused') {
          toastBillingCustomerUnverified(tLicensing);
          setTopupPendingPriceId(null);
          return;
        }
        if (result.status !== 'ok') {
          setUnavailable(true);
          setTopupPendingPriceId(null);
          return;
        }
        window.location.href = result.data.checkoutUrl;
      } catch (error) {
        toast.error(t('aiUsage.errors.topup', { defaultValue: 'Failed to start top-up checkout' }));
        setTopupPendingPriceId(null);
      }
    },
    [t, tLicensing],
  );

  const handleSaveAutoTopup = useCallback(
    async (nextEnabled?: boolean) => {
      const enabled = nextEnabled ?? autoEnabled;
      setSavingAuto(true);
      try {
        const settings: AiAutoTopupSettings = { enabled };
        const thresholdValue = Number(autoThreshold);
        if (autoThreshold.trim() !== '' && Number.isFinite(thresholdValue)) {
          settings.thresholdCredits = thresholdValue;
        }
        if (autoPack) {
          settings.packPriceId = autoPack;
        }
        const updated = await setAiAutoTopup(settings);
        if (updated.status !== 'ok') {
          setUnavailable(true);
          return;
        }
        setSummary(updated.data);
        toast.success(t('aiUsage.autoTopup.saved', { defaultValue: 'Auto top-up settings saved' }));
      } catch (error) {
        // Revert the optimistic toggle to the persisted value.
        if (summary) {
          setAutoEnabled(summary.autoTopup.enabled);
        }
        toast.error(t('aiUsage.errors.autoTopup', { defaultValue: 'Failed to save auto top-up settings' }));
      } finally {
        setSavingAuto(false);
      }
    },
    [autoEnabled, autoThreshold, autoPack, summary, t],
  );

  const packOptions = useMemo(
    () =>
      packs.map((pack) => ({
        value: pack.priceId,
        label:
          pack.credits != null
            ? t('aiUsage.topup.packWithCredits', {
                defaultValue: '{{label}} ({{credits}} credits)',
                label: pack.label,
                credits: formatFull(pack.credits),
              })
            : pack.label,
      })),
    [packs, t],
  );

  // Gateway not configured for this deployment: nothing actionable for the
  // user, so hide the section rather than show an error.
  if (unavailable) {
    return null;
  }

  if (loading) {
    return (
      <SettingsSection
        id="ai-usage-section"
        title={t('aiUsage.title', { defaultValue: 'AI usage' })}
        description={t('aiUsage.subtitle', { defaultValue: 'Credit-based billing for Alga AI features' })}
      >
        <RefreshCw className="h-6 w-6 animate-spin text-gray-400" />
      </SettingsSection>
    );
  }

  if (!summary) {
    return (
      <SettingsSection
        id="ai-usage-section"
        title={t('aiUsage.title', { defaultValue: 'AI usage' })}
        description={t('aiUsage.subtitle', { defaultValue: 'Credit-based billing for Alga AI features' })}
      >
        <Alert variant="warning" showIcon={false}>
          <AlertDescription>
            {t('aiUsage.errors.unavailable', {
              defaultValue: 'AI usage details are currently unavailable. Please try again shortly.',
            })}
          </AlertDescription>
        </Alert>
      </SettingsSection>
    );
  }

  // --- Subscribe (upsell) state ---------------------------------------------
  if (!isSubscribed) {
    return (
      <SettingsSection
        id="ai-usage-section"
        title={t('aiUsage.title', { defaultValue: 'AI usage' })}
        description={t('aiUsage.subtitle', { defaultValue: 'Credit-based billing for Alga AI features' })}
      >
        <div className="space-y-title">
          <h4 className="font-semibold">
            {t('aiUsage.upsell.heading', { defaultValue: 'Add AI to your workspace' })}
          </h4>
          <p className="max-w-prose text-sm text-muted-foreground">
            {t('aiUsage.upsell.body', {
              defaultValue:
                'Subscribe to the AI add-on to unlock Alga AI across chat, email triage, and more. Your monthly plan includes a credit allotment; buy one-time top-ups or enable auto top-up any time.',
            })}
          </p>
        </div>
        <SettingsRow>
          <Button
            id="ai-usage-subscribe-button"
            onClick={handleSubscribe}
            disabled={subscribing}
          >
            {subscribing ? (
              <>
                <RefreshCw className="h-4 w-4 animate-spin" />
                {t('aiUsage.upsell.subscribing', { defaultValue: 'Redirecting…' })}
              </>
            ) : (
              <>
                <Sparkles className="h-4 w-4" />
                {t('aiUsage.upsell.subscribe', { defaultValue: 'Subscribe to AI add-on' })}
              </>
            )}
          </Button>
        </SettingsRow>
      </SettingsSection>
    );
  }

  // --- Subscribed: balance, usage, top-up, auto-top-up ----------------------
  const total = summary.totalBalanceCredits;
  const inGrace = total <= 0;
  const lowBalance = summary.lowBalance && !inGrace;
  const { percent: cyclePercent, resetsInDays } = cycleProgress(summary.cycleStartedAt);

  return (
    <div id="ai-usage-section">
      <SettingsSections>
        {/* Balance card */}
        <SettingsSection
          title={(
            <span className="flex flex-wrap items-center gap-toolbar">
              {t('aiUsage.title', { defaultValue: 'AI usage' })}
              <Badge variant={statusBadgeVariant(summary.subscriptionStatus)}>
                {subscriptionStatusLabel(t, summary.subscriptionStatus)}
              </Badge>
            </span>
          )}
          description={t('aiUsage.subtitle', { defaultValue: 'Credit-based billing for Alga AI features' })}
          actions={(
            <Button
              id="ai-usage-refresh"
              variant="ghost" size="icon"
              onClick={() => void loadSummary()}
              aria-label={t('aiUsage.refresh', { defaultValue: 'Refresh' })}
              title={t('aiUsage.refresh', { defaultValue: 'Refresh' })}
            >
              <RefreshCw className="h-4 w-4" />
            </Button>
          )}
        >
          {inGrace && (
            <Alert variant="warning" showIcon={false} id="ai-usage-grace-alert">
              <AlertDescription>
                <div className="flex items-center gap-toolbar">
                  <AlertTriangle className="h-4 w-4 text-warning" />
                  <span className="font-medium">
                    {t('aiUsage.grace.title', { defaultValue: 'Credits exhausted — grace buffer in use' })}
                  </span>
                </div>
                <p className="text-sm mt-fact">
                  {t('aiUsage.grace.body', {
                    defaultValue:
                      'AI keeps working within a small grace buffer of {{grace}} credits. Top up to avoid a hard stop.',
                    grace: formatFull(summary.graceLimitCredits),
                  })}
                </p>
              </AlertDescription>
            </Alert>
          )}

          {lowBalance && (
            <Alert variant="warning" showIcon={false} id="ai-usage-low-balance-alert">
              <AlertDescription>
                <div className="flex items-center gap-toolbar">
                  <AlertTriangle className="h-4 w-4 text-warning" />
                  <span className="font-medium">
                    {t('aiUsage.lowBalance.title', { defaultValue: 'Low credit balance' })}
                  </span>
                </div>
                <p className="text-sm mt-fact">
                  {t('aiUsage.lowBalance.body', {
                    defaultValue: 'Consider topping up or enabling auto top-up to avoid interruptions.',
                  })}
                </p>
              </AlertDescription>
            </Alert>
          )}

          <div className="grid grid-cols-1 gap-field sm:grid-cols-3">
            <div className={`rounded-lg border p-tile ${inGrace || lowBalance ? 'border-warning/50 bg-warning/5' : ''}`}>
              <p className="text-sm text-gray-500">
                {t('aiUsage.balance.total', { defaultValue: 'Total balance' })}
              </p>
              <p className={`text-2xl font-bold ${total <= 0 ? 'text-destructive' : 'text-gray-900'}`}>
                {formatFull(total)}
              </p>
              <p className="text-xs text-gray-400">
                {t('aiUsage.balance.creditsUnit', { defaultValue: 'credits' })}
              </p>
            </div>
            <div className="rounded-lg border p-tile">
              <p className="text-sm text-gray-500">
                {t('aiUsage.balance.included', { defaultValue: 'Included (monthly)' })}
              </p>
              <p className="text-2xl font-bold text-gray-900">
                {formatFull(summary.includedBalanceCredits)}
              </p>
              <p className="text-xs text-gray-400">
                {t('aiUsage.balance.resetsMonthly', { defaultValue: 'resets each cycle' })}
              </p>
            </div>
            <div className="rounded-lg border p-tile">
              <p className="text-sm text-gray-500">
                {t('aiUsage.balance.topup', { defaultValue: 'Top-up (persists)' })}
              </p>
              <p className="text-2xl font-bold text-gray-900">
                {formatFull(summary.topupBalanceCredits)}
              </p>
              <p className="text-xs text-gray-400">
                {t('aiUsage.balance.carriesOver', { defaultValue: 'carries over' })}
              </p>
            </div>
          </div>

          {/* Cycle progress */}
          <div className="space-y-head">
            <div className="flex items-center justify-between text-sm text-gray-500">
              <span>{t('aiUsage.cycle.label', { defaultValue: 'Billing cycle' })}</span>
              {resetsInDays != null && (
                <span>
                  {t('aiUsage.cycle.resetsIn', {
                    defaultValue: 'Resets in {{days}} days',
                    days: resetsInDays,
                  })}
                </span>
              )}
            </div>
            <Progress value={cyclePercent} />
          </div>
        </SettingsSection>

        {/* Top-up card */}
        <SettingsSection
          title={t('aiUsage.topup.title', { defaultValue: 'Buy top-up credits' })}
          description={t('aiUsage.topup.description', {
            defaultValue: 'One-time credit packs that never expire.',
          })}
        >
          {packs.length === 0 ? (
            <p className="text-sm text-gray-500">
              {t('aiUsage.topup.noPacks', {
                defaultValue: 'No top-up packs are configured yet.',
              })}
            </p>
          ) : (
            <SettingsRow>
              {packs.map((pack) => (
                <Button
                  key={pack.priceId}
                  id={`ai-usage-topup-${pack.priceId}`}
                  variant="outline"
                  onClick={() => void handleTopup(pack.priceId)}
                  disabled={topupPendingPriceId !== null}
                >
                  {topupPendingPriceId === pack.priceId ? (
                    <RefreshCw className="h-4 w-4 animate-spin" />
                  ) : (
                    <Zap className="h-4 w-4" />
                  )}
                  {pack.credits != null
                    ? t('aiUsage.topup.packWithCredits', {
                        defaultValue: '{{label}} ({{credits}} credits)',
                        label: pack.label,
                        credits: formatFull(pack.credits),
                      })
                    : pack.label}
                </Button>
              ))}
            </SettingsRow>
          )}
        </SettingsSection>

        {/* Auto top-up card */}
        <SettingsSection
          title={t('aiUsage.autoTopup.title', { defaultValue: 'Auto top-up' })}
          description={t('aiUsage.autoTopup.description', {
            defaultValue: 'Automatically buy a pack when your balance drops below a threshold.',
          })}
        >
          <SettingsSwitchField
            id="ai-usage-autotopup-toggle"
            checked={autoEnabled}
            onCheckedChange={(checked) => {
              setAutoEnabled(checked);
              void handleSaveAutoTopup(checked);
            }}
            label={t('aiUsage.autoTopup.enable', { defaultValue: 'Enable auto top-up' })}
            help={t('aiUsage.autoTopup.enableHelp', {
              defaultValue: 'Uses your saved payment method for off-session charges.',
            })}
            disabled={savingAuto}
          />

          {autoEnabled && (
            <>
              <SettingsRow>
                <SettingsField
                  label={t('aiUsage.autoTopup.threshold', { defaultValue: 'Threshold (credits)' })}
                  htmlFor="ai-usage-autotopup-threshold"
                >
                  <NumericInput
                    id="ai-usage-autotopup-threshold"
                    disabled={savingAuto}
                    maxDecimals={0}
                    min={0}
                    value={textToNumber(autoThreshold)}
                    onChange={(value) => setAutoThreshold(numberToText(value))}
                  />
                </SettingsField>
                <SettingsField
                  label={t('aiUsage.autoTopup.pack', { defaultValue: 'Pack to purchase' })}
                  htmlFor="ai-usage-autotopup-pack"
                >
                  <CustomSelect
                    id="ai-usage-autotopup-pack"
                    options={packOptions}
                    value={autoPack}
                    onValueChange={setAutoPack}
                    placeholder={t('aiUsage.autoTopup.selectPack', { defaultValue: 'Select a pack' })}
                    disabled={savingAuto || packOptions.length === 0}
                  />
                </SettingsField>
              </SettingsRow>
              <SettingsRow>
                <Button
                  id="ai-usage-autotopup-save"
                  onClick={() => void handleSaveAutoTopup()}
                  disabled={savingAuto}
                >
                  {savingAuto ? (
                    <>
                      <RefreshCw className="h-4 w-4 animate-spin" />
                      {t('common:actions.saving')}
                    </>
                  ) : (
                    t('aiUsage.autoTopup.save', { defaultValue: 'Save auto top-up' })
                  )}
                </Button>
              </SettingsRow>
            </>
          )}
        </SettingsSection>

        {/* Usage history card */}
        <SettingsSection
          wide
          title={t('aiUsage.history.title', { defaultValue: 'Usage history' })}
          description={t('aiUsage.history.description', { defaultValue: 'Per-request credit consumption.' })}
        >
          <ListFilterToolbar controller={list} />
          <div className="overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>{t('aiUsage.history.date', { defaultValue: 'Date' })}</TableHead>
                  <TableHead>{t('aiUsage.history.feature', { defaultValue: 'Feature' })}</TableHead>
                  <TableHead>{t('aiUsage.history.model', { defaultValue: 'Model' })}</TableHead>
                  <TableHead className="text-right">
                    {t('aiUsage.history.tokens', { defaultValue: 'Tokens' })}
                  </TableHead>
                  <TableHead className="text-right">
                    {t('aiUsage.history.credits', { defaultValue: 'Credits' })}
                  </TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {events.length === 0 && !loadingUsage ? (
                  <TableRow>
                    <TableCell colSpan={5} className="text-center text-sm text-gray-500 py-empty">
                      {t('aiUsage.history.empty', { defaultValue: 'No usage recorded yet.' })}
                    </TableCell>
                  </TableRow>
                ) : (
                  events.map((event) => (
                    <TableRow key={event.usageId}>
                      <TableCell className="whitespace-nowrap">
                        {new Date(event.createdAt).toLocaleString()}
                      </TableCell>
                      <TableCell>{featureLabel(t, event.feature)}</TableCell>
                      <TableCell className="text-gray-500">{event.model}</TableCell>
                      <TableCell className="text-right">{formatCompact(event.totalTokens)}</TableCell>
                      <TableCell className="text-right font-medium">
                        {formatFull(event.creditsCharged)}
                      </TableCell>
                    </TableRow>
                  ))
                )}
              </TableBody>
            </Table>
          </div>
          {cursor && (
            <SettingsRow>
              <Button
                id="ai-usage-history-load-more"
                variant="outline"
                onClick={() => void loadUsagePage(cursor, false)}
                disabled={loadingUsage}
              >
                {loadingUsage ? (
                  <>
                    <RefreshCw className="h-4 w-4 animate-spin" />
                    {t('aiUsage.history.loading', { defaultValue: 'Loading…' })}
                  </>
                ) : (
                  t('aiUsage.history.loadMore', { defaultValue: 'Load more' })
                )}
              </Button>
            </SettingsRow>
          )}
        </SettingsSection>
      </SettingsSections>
    </div>
  );
}
