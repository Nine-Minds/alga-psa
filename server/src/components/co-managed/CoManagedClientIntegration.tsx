'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useCapability } from '@alga-psa/ui/hooks';
import { useFormatters, useTranslation } from '@alga-psa/ui/lib/i18n/client';
import type { ClientCoManagedIntegrationProps, ClientCoManagedSlots } from '@alga-psa/clients/context/ClientCrossFeatureContext';
import { getCoManagedClientManagement, getCoManagedPurchaseState } from '@/lib/actions/coManagedActions';
import CoManagedClientView from './CoManagedClientView';
import { getCoManagedSeatClientState } from '@/lib/actions/coManagedSeatActions';
import CoManagedSeatClientView, { type CoManagedSeatClientState } from './CoManagedSeatClientView';
import { hasSeatTrialRecoveryAction } from '@enterprise/lib/actions/coManagedSeatTrialRecovery';
import CoManagedSeatTrial from '@enterprise/components/co-managed/CoManagedSeatTrial';
import CoManagedShapeChooser from './CoManagedShapeChooser';
import { useSeatTrialOffer } from './useSeatTrialOffer';
import { workspaceSetupOpen } from '@/lib/co-managed/clientRelationshipSummary';
import { resolveSeatEnableStory } from '@/lib/co-managed/seatEnableStory';

type View = Awaited<ReturnType<typeof getCoManagedClientManagement>>;

/**
 * App-owned co-managed integration for the client record. It owns capability
 * admission and the shared refresh state behind the co-managed tab. When the
 * capability does not admit this tenant it renders the ordinary client with no
 * feature slots and starts no feature read.
 */
export default function ClientCoManagedIntegration({ clientId, clientName, idPrefix, relationshipId, initialSeatTrialRecovery, children }: ClientCoManagedIntegrationProps) {
  const { t } = useTranslation('msp/licensing');
  const { formatDate } = useFormatters();
  const { admitted } = useCapability('co-managed');
  // The seat shape is a second capability. With it closed nothing below reads or renders seat state.
  const seatCapability = useCapability('co-managed-seat');
  // Open = existing seat state to show (serves) OR a start CTA to offer (admits). Reads of existing state alone use `enabled`;
  // an action the server admits-gates uses `admitted` (see CoManagedSeatArrangementEnd).
  // LEVERAGE: pattern seat-open — `enabled || admitted` written twice; a `capabilityOpen(result)` helper if a third site appears.
  const seatOpen = seatCapability.enabled || seatCapability.admitted;
  const [seatState, setSeatState] = useState<CoManagedSeatClientState | null>(null);
  const seatGeneration = useRef(0);
  // One read of the seat trial offer feeds both the trial card and the Enable chooser, so they tell one story.
  const [recoveryClient, setRecoveryClient] = useState<string | undefined>(
    initialSeatTrialRecovery === true ? clientId : undefined,
  );
  useEffect(() => {
    let current = true;
    if (seatOpen) {
      setRecoveryClient(undefined);
      return () => { current = false; };
    }
    if (typeof initialSeatTrialRecovery === 'boolean') {
      setRecoveryClient(initialSeatTrialRecovery ? clientId : undefined);
      return () => { current = false; };
    }
    const request = initialSeatTrialRecovery !== undefined
      ? Promise.resolve(initialSeatTrialRecovery)
      : hasSeatTrialRecoveryAction(clientId);
    void request.then((open) => {
      if (current) setRecoveryClient(open ? clientId : undefined);
    }).catch(() => { if (current) setRecoveryClient(undefined); });
    return () => { current = false; };
  }, [clientId, seatOpen, initialSeatTrialRecovery]);
  // The offer is shown only in the seat tab/chooser or the recovery tab, so it is read only then; with the
  // seat capability closed and no recovery to offer, nothing would display it.
  const { offer: trialOffer, loading: trialLoading, reload: reloadTrial, story: trialStory } =
    useSeatTrialOffer(clientId, seatOpen || recoveryClient === clientId);
  const [view, setView] = useState<View | null>(null);
  const [status, setStatus] = useState<'idle' | 'loading' | 'ready' | 'error'>('idle');
  const [selectedRelationshipId, setSelectedRelationshipId] = useState<string | null>(relationshipId ?? null);
  const generation = useRef(0);
  const viewRef = useRef<View | null>(null);
  // The setup draft lives in the tab; the command center asks before discarding it.
  const dirtyRef = useRef(false);
  const [resetKey, setResetKey] = useState(0);

  // A client switch resets the slots and shows loading. A manual refresh keeps
  // the current slots so the registered tab survives; only a first-load failure
  // drops back to the ordinary client.
  const load = useCallback(async (relId: string | null, reset: boolean) => {
    const current = ++generation.current;
    if (reset) {
      viewRef.current = null;
      setView(null);
      setStatus('loading');
    }
    try {
      const next = await getCoManagedClientManagement(clientId, relId ?? undefined);
      if (generation.current !== current) return;
      viewRef.current = next;
      setView(next);
      setStatus('ready');
    } catch {
      if (generation.current !== current) return;
      if (!viewRef.current) { setView(null); setStatus('error'); }
    }
  }, [clientId]);
  const reload = useCallback(() => load(selectedRelationshipId, false), [load, selectedRelationshipId]);

  // Selecting a relationship updates this view in place; the URL is only synced
  // shallowly because routing would re-render the server tree and close the view.
  const selectRelationship = useCallback((relId: string | null) => {
    setSelectedRelationshipId(relId);
    if (typeof window !== 'undefined') {
      const query = new URLSearchParams({ tab: 'co-managed' });
      if (relId) query.set('relationshipId', relId);
      window.history.replaceState(null, '', `${window.location.pathname}?${query.toString()}`);
    }
    void load(relId, false);
  }, [load]);

  useEffect(() => {
    if (!admitted) {
      generation.current += 1;
      viewRef.current = null;
      setView(null);
      setStatus('idle');
      return;
    }
    void load(relationshipId ?? null, true);
    return () => { generation.current += 1; };
    // Reset only for a new client or capability change; a deep-link relationship is applied at mount.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [admitted, clientId]);

  const loadSeat = useCallback(async () => {
    const current = ++seatGeneration.current;
    try {
      const next = await getCoManagedSeatClientState(clientId);
      if (seatGeneration.current === current) setSeatState(next);
    } catch {
      if (seatGeneration.current === current) setSeatState(null);
    }
  }, [clientId]);

  useEffect(() => {
    if (!seatOpen) { seatGeneration.current += 1; setSeatState(null); return; }
    void loadSeat();
    return () => { seatGeneration.current += 1; };
  }, [seatOpen, loadSeat]);

  // Whether the pool purchase is offered to this administrator. Asked only while the seat chooser is showing, so a
  // closed seat capability starts no read, and a closed purchase surface leaves the chooser exactly as it was.
  const choosing = seatOpen && Boolean(seatState?.enable);
  const [purchaseOpen, setPurchaseOpen] = useState(false);
  useEffect(() => {
    if (!choosing) { setPurchaseOpen(false); return; }
    let cancelled = false;
    void (async () => {
      try {
        const purchase = await getCoManagedPurchaseState();
        if (!cancelled) setPurchaseOpen(Boolean(purchase && (purchase.purchase.canPurchase || purchase.purchase.canResume)));
      } catch { if (!cancelled) setPurchaseOpen(false); }
    })();
    return () => { cancelled = true; };
  }, [choosing, seatState]);

  const reloadAll = useCallback(async () => {
    await Promise.all([admitted ? reload() : Promise.resolve(), seatOpen ? loadSeat() : Promise.resolve()]);
  }, [admitted, seatOpen, reload, loadSeat]);

  const workspaceReady = admitted && status === 'ready' && view !== null;
  // Seat state may not be there yet or may be unreadable; then the client renders as it always has.
  const seat = seatOpen ? seatState : null;


  const enable = seat?.enable ?? null;
  // Held back until the trial read settles, so a trial never shows as a red blocker first and a neutral note after.
  const trialEnds = trialStory === 'active' && trialOffer?.pilot?.deadline ? formatDate(new Date(trialOffer.pilot.deadline)) : undefined;
  const story = enable && !trialLoading
    ? resolveSeatEnableStory({ enable, trial: trialStory, purchaseOpen, workspaceOffered: true }) : null;
  const trial = <CoManagedSeatTrial key={clientId} offer={trialOffer} onReload={reloadTrial} clientId={clientId} onChanged={reloadAll} />;
  // When the trial is how Seat is enabled, the Seat option opens the trial card, so the tab shows it there and not twice.
  const showsChooser = Boolean(seat && !seat.panel && (!workspaceReady || (view !== null && workspaceSetupOpen(view))));
  const trialInChooser = story?.seatLeadsTo === 'trial' && showsChooser;
  const chooser = enable && story ? (workspace: React.ReactNode) => (
    <CoManagedShapeChooser clientId={clientId} idPrefix={idPrefix} enable={enable} workspaceSetup={workspace} purchaseOpen={purchaseOpen}
      story={story} trialEnds={trialEnds}
      seatTrial={trialInChooser ? trial : undefined}
      onEnabled={reloadAll} onDirtyChange={(dirty) => { dirtyRef.current = dirty; }} />
  ) : null;
  const heading = story?.heading ?? 'notEnabled';
  const topTrial = trialInChooser ? null : trial;
  const tabLabel = t('coManaged.client.tab', { defaultValue: 'Co-managed IT' });
  const tabBase = {
    id: 'co-managed',
    label: tabLabel,
    hasUnsavedChanges: () => dirtyRef.current,
    onDiscardUnsavedChanges: () => { dirtyRef.current = false; setResetKey((key) => key + 1); },
  };
  if (!workspaceReady || !view) {
    if (!seat) return <>{children(recoveryClient === clientId
      ? { tab: { ...tabBase, content: trial } } : null)}</>;
    // Seat-only: the workspace side is not open for this tenant, so the tab is the seat panel or chooser.
    const slots: ClientCoManagedSlots = {
      tab: { ...tabBase, content: (<>
        {topTrial}
        <CoManagedSeatClientView key={resetKey} state={seat} clientName={clientName} idPrefix={idPrefix} onReload={reloadAll} notEnabledHeading={heading}>
          {chooser?.(null)}
        </CoManagedSeatClientView></>) },
    };
    return <>{children(slots)}</>;
  }

  const slots: ClientCoManagedSlots = {
    tab: {
      ...tabBase,
      content: <>{topTrial}{seat?.panel ? (
        <CoManagedSeatClientView key={resetKey} state={seat} clientName={clientName} idPrefix={idPrefix} onReload={reloadAll} notEnabledHeading={heading} />
      ) : (
        <CoManagedClientView
          view={view}
          clientId={clientId}
          clientName={clientName}
          idPrefix={idPrefix}
          relationshipId={selectedRelationshipId}
          onSelectRelationship={selectRelationship}
          onReload={seat ? reloadAll : reload}
          resetKey={resetKey}
          onDirtyChange={(dirty) => { dirtyRef.current = dirty; }}
          renderSetup={chooser ?? undefined}
          notEnabledHeading={heading}
        />
      )}</>,
    },
  };
  return <>{children(slots)}</>;
}
