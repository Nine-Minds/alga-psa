'use client';

import React, { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { Button } from '@alga-psa/ui/components/Button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@alga-psa/ui/components/Card';
import { Badge, type BadgeVariant } from '@alga-psa/ui/components/Badge';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { AlertTriangle, ArrowRight, CalendarClock, Clock, CreditCard, Hourglass, RefreshCw, UserPlus } from 'lucide-react';
import AsyncClientPicker from '@alga-psa/ui/components/AsyncClientPicker';
import { useFormatters, useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { currencyFractionDigits } from '@alga-psa/core/formatters';
import { coManagedSeatMessage } from '@/components/co-managed/coManagedSeatMessage';
import CoManagedSeatContactField from '@/components/co-managed/CoManagedSeatContactField';
import CoManagedSeatBoardPicker, { type SeatBoardChoice } from '@/components/co-managed/CoManagedSeatBoardPicker';
import CoManagedPurchaseReview from '@/components/co-managed/CoManagedPurchaseReview';
import { useCoManagedPurchaseController } from '@/components/co-managed/useCoManagedPurchaseController';
import { BillingCustomerUnverifiedMessage } from '../licensing/BillingCustomerUnverifiedNotice';
import { BILLING_CUSTOMER_UNVERIFIED } from '../../lib/billingErrorCodes';
import { newCoManagedOperationId } from '@/components/co-managed/coManagedOperationId';
import { getCoManagedSeatAdminOptions } from '@/lib/actions/coManagedSeatActions';
import type { SeatTrialOffer } from '@/components/co-managed/useSeatTrialOffer';
import { prepareCoManagedSeatTrialAction, resumeCoManagedSeatTrialAction,
  replaceCoManagedSeatTrialTechnicianAction, cancelCoManagedSeatTrialAction, reviewSeatTrialConversionAction,
  purchaseSeatForTrialAction, applyPaidSeatToTrialAction, cancelSeatTrialConversionAction } from '../../lib/actions/coManagedSeatTrialActions';

type TrialError = 'boardChoicesFailed' | 'actionFailed';
type TrialNotice = 'invitationSent' | 'invitationSaved' | 'deliveryFailed' | 'replacementSent' | 'replacementSaved';
const cutoffFormat: Intl.DateTimeFormatOptions = {
  year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: '2-digit',
};
const statusVariant: Record<string, BadgeVariant> = {
  active: 'success', paid: 'success', pending: 'info', base_paused: 'warning', checkout_pending: 'warning',
  expired: 'error', ended: 'default-muted',
};

const isRejected = (result: unknown): result is { rejected: true; errorCode: string } =>
  typeof result === 'object' && result !== null && 'rejected' in result;

/** Presentational: the offer is read once by `useSeatTrialOffer` (shared with the Enable chooser); this card never fetches it. */
export default function CoManagedSeatTrial({ offer, onReload, clientId, onChanged }: {
  offer: SeatTrialOffer | null; onReload: () => Promise<void>; clientId?: string; onChanged?: () => void;
}) {
  const { t } = useTranslation('msp/licensing');
  const { formatCurrency, formatDate } = useFormatters();
  const [error, setError] = useState<TrialError | null>(null);
  const [rejection, setRejection] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [contact, setContact] = useState('');
  const [scope, setScope] = useState<SeatBoardChoice>({});
  const [boards, setBoards] = useState<Array<{ boardId: string; name: string }>>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [useSpare, setUseSpare] = useState(false);
  const [notice, setNotice] = useState<TrialNotice | null>(null);
  const operation = useRef(newCoManagedOperationId());
  const pilot = offer?.pilot;
  const prefix = clientId ? 'client-seat-trial' : 'overview-seat-trial';
  useEffect(() => {
    if (!clientId || !offer?.canStart) return;
    let current = true;
    void getCoManagedSeatAdminOptions(clientId).then(next => { if (current) setBoards(next.boards); })
      .catch(() => { if (current) setError('boardChoicesFailed'); });
    return () => { current = false; };
  }, [clientId, offer?.canStart]);
  const controller = useCoManagedPurchaseController({
    confirm: async (input, quote) => {
      if (!pilot) throw new Error('Trial unavailable');
      return purchaseSeatForTrialAction({ trialId: pilot.trialId, ...input, quote });
    },
  });
  if (!offer) return null;
  // A trial converted to a paid seat is over: its seat now lives in the pool and the client's seat panel,
  // and a "15-day trial ends …" card beside "Using a paid seat" only contradicts them.
  if (pilot?.status === 'paid' && !pilot.pendingPurchase && !pilot.conversionFailed && !offer.canStart) return null;
  const refresh = async () => { await onReload(); onChanged?.(); };
  // Same contract as CoManagedSeatPanel.run: a refusal the server names comes back as data and is
  // worded by coManagedSeatMessage; anything thrown is unknown and gets the generic message.
  const run = async (work: () => Promise<unknown>) => {
    setBusy(true); setError(null); setRejection(null);
    try {
      const result = await work();
      if (isRejected(result)) {
        setRejection(result.errorCode === BILLING_CUSTOMER_UNVERIFIED ? BILLING_CUSTOMER_UNVERIFIED : coManagedSeatMessage(result.errorCode, t, 'trial'));
        return;
      }
      await refresh();
    } catch { setError('actionFailed'); }
    finally { setBusy(false); }
  };
  const terms = offer.price && formatCurrency(
    offer.price.unitAmount / 10 ** currencyFractionDigits(offer.price.currency), offer.price.currency,
  );
  const setupClientId = clientId ? null : (offer.clientId ?? selected);
  const hasSetupActions = clientId && (offer.canStart || (pilot?.status === 'pending' && !pilot.pendingPurchase));
  const hasPurchaseActions = pilot != null && offer.canPurchase && (pilot.pendingPurchase != null || !['ended', 'paid'].includes(pilot.status));
  const earlierBaseUntil = pilot?.baseUntil && (!pilot.deadline || Date.parse(pilot.baseUntil) < Date.parse(pilot.deadline))
    ? pilot.baseUntil : null;
  return <Card id={prefix}>
    <CardHeader className="gap-toolbar space-y-0 sm:flex-row sm:items-start sm:justify-between">
      <div className="flex min-w-0 items-start gap-toolbar">
        <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-[rgb(var(--color-primary-500)/0.12)] text-[rgb(var(--color-text-900))]" aria-hidden>
          <UserPlus className="h-5 w-5" />
        </div>
        <div className="min-w-0 space-y-title">
          <CardTitle>{t('coManaged.trial.title')}</CardTitle>
          <CardDescription className="max-w-3xl leading-relaxed">{t('coManaged.trial.description')}</CardDescription>
        </div>
      </div>
      {pilot && <div role="status" className="shrink-0 self-start">
        <Badge id={prefix + '-status'} variant={statusVariant[pilot.status] ?? 'default-muted'}>
          {t(`coManaged.trial.status.${pilot.status}`)}
        </Badge>
      </div>}
    </CardHeader>
    <CardContent className="space-y-field">
      {pilot && (pilot.deadline || earlierBaseUntil || pilot.pendingPurchase || pilot.conversionFailed) && <div role="status" className="grid gap-block rounded-lg border border-border bg-[rgb(var(--color-border-50))] p-tile text-sm sm:grid-cols-2">
        {pilot.deadline && <DetailRow icon={<CalendarClock className="h-4 w-4" />}>
          {t('coManaged.trial.deadline', { date: formatDate(pilot.deadline, cutoffFormat) })}
        </DetailRow>}
        {earlierBaseUntil && <DetailRow icon={<Clock className="h-4 w-4" />}>
          {t('coManaged.trial.baseUntil', { date: formatDate(earlierBaseUntil, cutoffFormat) })}
        </DetailRow>}
        {pilot.pendingPurchase && <DetailRow icon={<Hourglass className="h-4 w-4" />}>{t('coManaged.trial.purchaseAwaitingVerification')}</DetailRow>}
        {pilot.conversionFailed && <DetailRow tone="warning" icon={<AlertTriangle className="h-4 w-4" />}>{t('coManaged.trial.conversionFailed')}</DetailRow>}
      </div>}
      {terms && <p className="flex items-start gap-toolbar text-sm text-[rgb(var(--color-text-600))]">
        <CreditCard className="mt-0.5 h-4 w-4 shrink-0 text-[rgb(var(--color-text-400))]" aria-hidden />
        <span>{t('coManaged.trial.terms', { amount: terms })}</span>
      </p>}
      {!clientId && offer.canStart && <div className="max-w-md">
        <AsyncClientPicker id={prefix + '-client'} selectedClientId={selected} onSelect={setSelected} />
      </div>}
      {hasSetupActions && <div className="space-y-field">
        {offer.canStart && <CoManagedSeatBoardPicker boards={boards} idPrefix={prefix} value={scope} onChange={setScope} />}
        {offer.intake && <CoManagedSeatContactField clientId={clientId} value={contact} onChange={setContact} idPrefix={prefix} />}
      </div>}
      {hasPurchaseActions && useSpare && !pilot.pendingPurchase && <p className="text-sm text-[rgb(var(--color-text-600))]">{t('coManaged.trial.spareSeatTerms')}</p>}
      {(setupClientId || hasSetupActions || pilot) && <div className="flex flex-wrap items-center gap-toolbar border-t border-border pt-block">
        {setupClientId && <Button id={prefix + '-setup'} variant="outline" asChild>
          <Link href={'/msp/clients/' + encodeURIComponent(setupClientId) + '?tab=co-managed'}>
            {t('coManaged.trial.openSetup')}<ArrowRight className="ml-toolbar h-4 w-4" aria-hidden />
          </Link>
        </Button>}
        {hasSetupActions && <>
          {offer.canStart && <Button id={prefix + '-invite'} disabled={busy || !contact} onClick={() => void run(async () => {
            const result = await prepareCoManagedSeatTrialAction({ clientId, contactId: contact, operationId: operation.current,
              boards: Object.entries(scope).map(([boardId, entry]) => ({ boardId, canCreate: entry.canCreate })) });
            if (isRejected(result)) return result;
            setNotice(result.delivered ? 'invitationSent' : 'invitationSaved');
          })}>{t('coManaged.trial.invite')}</Button>}
          {(pilot?.status === 'pending' && !pilot.pendingPurchase) && <>
            {offer.intake && pilot.invited && <Button id={prefix + '-resend'} variant="outline" disabled={busy} onClick={() => void run(async () => {
              const result = await resumeCoManagedSeatTrialAction(pilot.trialId);
              if (isRejected(result)) return result;
              setNotice(result.delivered ? 'invitationSent' : 'deliveryFailed');
            })}>{t('coManaged.trial.resend')}</Button>}
            {offer.intake && <Button id={prefix + '-replace'} variant="outline" disabled={busy || !contact} onClick={() => void run(async () => {
              const result = await replaceCoManagedSeatTrialTechnicianAction({ trialId: pilot.trialId, contactId: contact });
              if (isRejected(result)) return result;
              setNotice(result.delivered ? 'replacementSent' : 'replacementSaved');
            })}>{t('coManaged.trial.replace')}</Button>}
            <Button id={prefix + '-cancel'} variant="outline" disabled={busy} onClick={() => void run(async () => {
              const result = await cancelCoManagedSeatTrialAction(pilot.trialId);
              if (isRejected(result)) return result;
              operation.current = newCoManagedOperationId();
            })}>{t('coManaged.trial.cancelInvitation')}</Button>
          </>}
        </>}
        {hasPurchaseActions && <>
          {pilot.pendingPurchase ? <>
            <Button id={prefix + '-resume'} onClick={() => void run(() => controller.replay(pilot.pendingPurchase!.operationId, pilot.pendingPurchase!.quantity))}>{t('coManaged.trial.resumePurchase')}</Button>
            <Button id={prefix + '-cancel-purchase'} variant="outline" onClick={() => void run(() => cancelSeatTrialConversionAction(pilot.trialId))}>{t('coManaged.trial.cancelConversion')}</Button>
          </> : useSpare
            ? <Button id={prefix + '-use-paid'} disabled={busy} onClick={() => void run(async () => { setUseSpare(false); await applyPaidSeatToTrialAction(pilot.trialId); })}>{t('coManaged.trial.confirmSpareSeat')}</Button>
            : <Button id={prefix + '-review'} disabled={busy} onClick={() => void run(async () => {
              const review = await reviewSeatTrialConversionAction(pilot.trialId);
              if (isRejected(review)) return review;
              if (review.kind === 'spare') setUseSpare(true);
              else controller.startNewReview(review);
            })}>{t('coManaged.trial.keepSeat')}</Button>}
          {(pilot.status === 'base_paused' || !pilot.baseUntil || Date.parse(pilot.baseUntil) <= Date.now()) && <Button id={prefix + '-account'} variant="outline" asChild>
            <Link href={'/msp/account?seatTrialClient=' + encodeURIComponent(offer.clientId!)}>{t('coManaged.trial.restoreBase')}</Link>
          </Button>}
        </>}
        {pilot && <Button id={prefix + '-refresh'} variant="outline" disabled={busy} onClick={() => void run(async () => {})}>
          <RefreshCw className={'mr-toolbar h-4 w-4' + (busy ? ' animate-spin' : '')} aria-hidden />{t('coManaged.trial.refresh')}
        </Button>}
      </div>}
      {hasPurchaseActions &&
        <CoManagedPurchaseReview controller={controller} idPrefix={prefix} onConfirmed={refresh} />}
      {notice && <Alert variant="info" role="status">
        <AlertDescription>{notice === 'invitationSent' ? t('coManaged.seat.technicians.sent') : t(`coManaged.trial.notice.${notice}`)}</AlertDescription>
      </Alert>}
      {(error || rejection || controller.error) && <Alert variant="destructive">
        <AlertDescription>{rejection === BILLING_CUSTOMER_UNVERIFIED || (!rejection && !error && controller.error === 'customer_unverified')
          ? <BillingCustomerUnverifiedMessage t={t} linkId={prefix + '-billing-support-link'} />
          : rejection ?? (error ? t(`coManaged.trial.error.${error}`) : t('coManaged.trial.error.paymentFailed'))}</AlertDescription>
      </Alert>}
    </CardContent>
  </Card>;
}

function DetailRow({ icon, tone, children }: { icon: React.ReactNode; tone?: 'warning'; children: React.ReactNode }) {
  return <p className={'flex items-start gap-toolbar ' + (tone === 'warning' ? 'text-[rgb(var(--color-accent-700))] sm:col-span-2' : 'text-[rgb(var(--color-text-700))]')}>
    <span className="mt-0.5 shrink-0 text-[rgb(var(--color-text-400))]" aria-hidden>{icon}</span>
    <span>{children}</span>
  </p>;
}
