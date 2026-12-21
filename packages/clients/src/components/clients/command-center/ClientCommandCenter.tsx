'use client';

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { Globe, Mail, MapPin, Phone, type LucideIcon } from 'lucide-react';
import { ConfirmationDialog } from '@alga-psa/ui/components/ConfirmationDialog';
import { PhoneText } from '@alga-psa/ui/components/PhoneText';
import { BentoTile, BentoTileEmpty, BentoTileSkeleton, useTileData } from '@alga-psa/ui/components/bento';
import type { TabContent } from '@alga-psa/ui/components/CustomTabs';
import type { SurveyClientSatisfactionSummary } from '@alga-psa/types';
import { getClientPulse } from '../../../actions/clientPulseActions';
import type {
  ClientAttentionFlag,
  ClientPulse,
  ClientTimelineEvent,
} from '../../../lib/commandCenterTypes';
import { useContactQuickViewDrawer } from '../../contacts/bento/useContactQuickViewDrawer';
import { useContactGroupDrawers } from '../../contacts/groups/useContactGroupDrawers';
import ConcernsCard from './ConcernsCard';
import ClientTimelinePanel from './ClientTimelinePanel';
import FocusViewHost from './FocusViewHost';
import SoftwareCard from './SoftwareCard';
import type { GetClientSoftwareSummary } from './ClientSoftwareView';
import {
  DocumentsCard,
  InstallBaseCard,
  LocationsCard,
  MoneyCard,
  NotesCard,
  PeopleCard,
  RecordCard,
  ServiceCard,
} from './PulseCards';
import { useCurrencyFormat } from '@alga-psa/ui/lib';
import { useFormatters } from '@alga-psa/ui/lib/i18n/client';
import { formatCurrencyFromMinorUnits } from '@alga-psa/core/formatters';

type TFn = (key: string, options?: Record<string, unknown>) => string;

interface ClientCommandCenterProps {
  idPrefix: string;
  clientId: string;
  tabs: TabContent[];
  /** Client software read action (assets-owned, injected); null hides the Software tile. */
  getSoftwareSummary?: GetClientSoftwareSummary | null;
  /** ?tab= value present when the page loaded (deep link, D3). */
  initialTabId?: string | null;
  /** Open a registered tab in place (e.g. a header summary action) without a server navigation. */
  openTabRequest?: { tabId: string; nonce: number } | null;
  /** Sync the focus-view state back into the URL (?tab=). */
  onTabUrlChange: (tabId: string | null) => void;
  /** Dirty state of the shared client-record edit buffer (Details / Additional Info). */
  hasUnsavedRecordChanges: boolean;
  /** Reset the record edit buffer to the saved client. */
  onDiscardRecordChanges: () => void;
  onNewTicket: () => void;
  onManageLocations: () => void;
  onAddContact?: (() => void) | null;
  /** Open a ticket in the shared drawer (composition-provided); falls back to navigation. */
  onOpenTicketDetails?: ((ticketId: string) => void | Promise<void>) | null;
  /** Bump when the host mutated pulse-visible data (quick-add ticket/contact) to refetch in place. */
  refreshNonce?: number;
  surveySummary: SurveyClientSatisfactionSummary | null;
  renderSurveySummaryCard: (props: { summary: SurveyClientSatisfactionSummary | null }) => React.ReactNode;
  /** AlgaDesk composes the command center without billing/inventory surfaces. */
  isAlgaDeskMode?: boolean;
  /** Whether the viewer holds `client:update` and should see RecordCard edit affordances. */
  canUpdateClient?: boolean;
  /** Server-started first-paint data; each tile falls back to its client fetch when absent. */
  initialPulse?: Promise<any>;
  initialTimeline?: Promise<any>;
  initialSoftware?: Promise<any>;
  t: TFn;
}

// Focus views editing the shared client-record buffer — closing these while
// dirty is the silent-data-loss path the close guard exists for.
const RECORD_FORM_TAB_IDS = new Set(['details', 'additional-info']);

// Tile widths across the mosaic's breakpoints. The six-column canvas only
// opens at lg: between 640 and 1023px a 2-of-6 tile is under 200px, well below
// the 280px width the tile type scale is truncation-safe at.
const SPAN_FULL = 'sm:col-span-2 md:col-span-4 lg:col-span-6';
const SPAN_HERO = 'sm:col-span-2 md:col-span-4 lg:col-span-4';
const SPAN_HALF = 'sm:col-span-1 md:col-span-2 lg:col-span-3';
const SPAN_THIRD = 'sm:col-span-1 md:col-span-2 lg:col-span-2';

const IDENTITY_ICON_CLASS = 'inline w-3.5 h-3.5 -mt-0.5 mr-1 text-[rgb(var(--color-text-500))]';

export default function ClientCommandCenter({
  idPrefix,
  clientId,
  tabs,
  getSoftwareSummary = null,
  initialTabId,
  openTabRequest,
  onTabUrlChange,
  hasUnsavedRecordChanges,
  onDiscardRecordChanges,
  onNewTicket,
  onManageLocations,
  onAddContact,
  onOpenTicketDetails,
  refreshNonce = 0,
  surveySummary,
  renderSurveySummaryCard,
  isAlgaDeskMode = false,
  canUpdateClient = false,
  initialPulse,
  initialTimeline,
  initialSoftware,
  t,
}: ClientCommandCenterProps) {
  const router = useRouter();
  const tabIds = useMemo(() => new Set(tabs.map((tab) => tab.id)), [tabs]);
  const [focusTabId, setFocusTabId] = useState<string | null>(null);

  // Deep-link consumption (D3). Some tabs join the registry asynchronously
  // (e.g. Equipment appears after its permission check resolves), so the
  // ?tab= deep link must wait for its tab instead of being decided at mount.
  // Consumed exactly once; any user interaction cancels a pending deep link.
  const deepLinkConsumedRef = useRef(false);
  useEffect(() => {
    if (deepLinkConsumedRef.current) return;
    if (!initialTabId) {
      deepLinkConsumedRef.current = true;
      return;
    }
    if (tabIds.has(initialTabId)) {
      deepLinkConsumedRef.current = true;
      setFocusTabId(initialTabId);
    }
  }, [initialTabId, tabIds]);

  // Bumped when a drawer edit changed data the cards summarize (e.g. a contact
  // saved from the quick view) — refetches in place, keeping the current cards.
  const [pulseRefreshKey, setPulseRefreshKey] = useState(0);
  const pulseFallback = useCallback(
    () => t('clientCommandCenter.pulseError', { defaultValue: 'Could not load the client snapshot.' }),
    [t],
  );
  const { data: pulse, error: pulseError } = useTileData<ClientPulse>(
    () => getClientPulse(clientId),
    [clientId, pulseRefreshKey, refreshNonce],
    pulseFallback,
    initialPulse,
  );

  const openContactQuickView = useContactQuickViewDrawer();
  const handleOpenContact = useCallback((contactId: string) => {
    void openContactQuickView(contactId, {
      onChangesSaved: () => setPulseRefreshKey((key) => key + 1),
    });
  }, [openContactQuickView]);
  const { openQuickView: openContactGroupQuickView } = useContactGroupDrawers();
  const handleOpenContactGroup = useCallback((groupId: string) => {
    void openContactGroupQuickView(groupId, {
      onChanged: () => setPulseRefreshKey((key) => key + 1),
    });
  }, [openContactGroupQuickView]);

  const openFocus = useCallback((tabId: string) => {
    if (!tabIds.has(tabId)) return;
    deepLinkConsumedRef.current = true;
    setFocusTabId(tabId);
    onTabUrlChange(tabId);
  }, [tabIds, onTabUrlChange]);

  // Header summary actions ask for a tab by nonce, keeping the focus view open
  // in place instead of navigating (which would re-render the server tree).
  const lastOpenTabRequestRef = useRef<number | null>(null);
  useEffect(() => {
    if (!openTabRequest || lastOpenTabRequestRef.current === openTabRequest.nonce) return;
    lastOpenTabRequestRef.current = openTabRequest.nonce;
    if (tabIds.has(openTabRequest.tabId)) openFocus(openTabRequest.tabId);
  }, [openTabRequest, tabIds, openFocus]);

  const [confirmDiscardOpen, setConfirmDiscardOpen] = useState(false);

  const focusedTab = useMemo(() => (focusTabId ? tabs.find((tab) => tab.id === focusTabId) ?? null : null), [focusTabId, tabs]);
  const focusedTabDirty = useCallback(() => Boolean(focusedTab?.hasUnsavedChanges?.()), [focusedTab]);
  const focusedRecordDirty = Boolean(hasUnsavedRecordChanges && focusTabId && RECORD_FORM_TAB_IDS.has(focusTabId));

  const closeFocus = useCallback(() => {
    // Closing a record form with pending edits reads as "done" while the edits
    // sit unsaved — confirm the discard instead of losing them silently. Feature
    // drafts (e.g. a co-managed setup form) report their own dirty state.
    if (focusedRecordDirty || focusedTabDirty()) {
      setConfirmDiscardOpen(true);
      return;
    }
    deepLinkConsumedRef.current = true;
    setFocusTabId(null);
    onTabUrlChange(null);
  }, [onTabUrlChange, focusedRecordDirty, focusedTabDirty]);

  /** First existing tab id from a preference list (AlgaDesk filters some out). */
  const resolveTab = useCallback((...preferred: string[]): string | null => {
    for (const candidate of preferred) {
      if (tabIds.has(candidate)) return candidate;
    }
    return null;
  }, [tabIds]);

  const focusOpener = useCallback((...preferred: string[]): (() => void) | null => {
    const target = resolveTab(...preferred);
    return target ? () => openFocus(target) : null;
  }, [resolveTab, openFocus]);

  const { money } = useCurrencyFormat();
  const { locale } = useFormatters();
  const currencyCode = pulse?.money?.currencyCode ?? 'USD';
  const formatMoney = useCallback((cents: number, currency = currencyCode) => {
    try {
      return formatCurrencyFromMinorUnits(cents, locale, currency);
    } catch {
      return money(cents);
    }
  }, [currencyCode, locale, money]);

  const navigateToRef = useCallback((refType: string, refId: string) => {
    switch (refType) {
      case 'ticket':
        // Stay on the client page: open the ticket in a drawer when the
        // composition layer provides one; full navigation is the fallback.
        if (onOpenTicketDetails) {
          void onOpenTicketDetails(refId);
        } else {
          router.push(`/msp/tickets/${refId}`);
        }
        return;
      case 'invoice':
        router.push(`/msp/invoices/${refId}`);
        return;
      case 'sales_order':
        router.push('/msp/inventory/sales-orders');
        return;
      case 'rma':
        router.push('/msp/inventory/rma');
        return;
      case 'quote':
        router.push('/msp/billing?tab=quotes');
        return;
      case 'stock_unit': {
        const target = resolveTab('equipment', 'assets');
        if (target) openFocus(target);
        return;
      }
      case 'interaction': {
        const target = resolveTab('interactions');
        if (target) openFocus(target);
        return;
      }
      default:
        break;
    }
  }, [router, resolveTab, openFocus, onOpenTicketDetails]);

  const handleFlagClick = useCallback((flag: ClientAttentionFlag) => {
    if (flag.refType && flag.refId) {
      navigateToRef(flag.refType, flag.refId);
    }
  }, [navigateToRef]);

  const handleTimelineEventClick = useCallback((event: ClientTimelineEvent) => {
    navigateToRef(event.refType, event.refId);
  }, [navigateToRef]);

  // The reach-the-customer basics, always visible: default location's phone
  // and email, website, and primary address. Only fields that exist render.
  const identityLocation = pulse?.locations.find((location) => location.is_default) ?? pulse?.locations[0] ?? null;
  const identityItems: Array<{ key: string; href: string | null; text: React.ReactNode }> = [];
  const identityText = (Icon: LucideIcon, value: string) => (
    <>
      <Icon className={IDENTITY_ICON_CLASS} aria-hidden="true" />
      {value}
    </>
  );
  if (identityLocation?.phone) {
    identityItems.push({ key: 'phone', href: null, text: <><Phone className={IDENTITY_ICON_CLASS} aria-hidden="true" /><PhoneText value={identityLocation.phone} extension={identityLocation.phone_extension} defaultCountry={identityLocation.country_code} /></> });
  }
  if (identityLocation?.email) {
    identityItems.push({ key: 'email', href: `mailto:${identityLocation.email}`, text: identityText(Mail, identityLocation.email) });
  }
  if (pulse?.record.url) {
    const href = /^https?:\/\//i.test(pulse.record.url) ? pulse.record.url : `https://${pulse.record.url}`;
    identityItems.push({ key: 'url', href, text: identityText(Globe, pulse.record.url) });
  }
  if (identityLocation?.address_line1) {
    identityItems.push({
      key: 'address',
      href: null,
      text: identityText(MapPin, [identityLocation.address_line1, identityLocation.city].filter(Boolean).join(', ')),
    });
  }

  // Persistent entry points to the focus views customers did not find. Only
  // views that exist for this composition (AlgaDesk drops some) render.
  const quickLinkCandidates: Array<{ key: string; id?: string; label: string; onClick: (() => void) | null }> = [
    { key: 'contacts', label: t('clientCommandCenter.quickLinks.contacts', { defaultValue: 'Contacts' }), onClick: focusOpener('contacts') },
    { key: 'assets', label: t('clientCommandCenter.quickLinks.assets', { defaultValue: 'Assets' }), onClick: focusOpener('assets') },
    { key: 'software', label: t('clientCommandCenter.quickLinks.software', { defaultValue: 'Software' }), onClick: focusOpener('software') },
    { key: 'opportunities', id: `${idPrefix}-open-opportunities`, label: t('clientDetails.opportunities', { defaultValue: 'Opportunities' }), onClick: focusOpener('opportunities') },
  ];
  const quickLinks = quickLinkCandidates.filter((link): link is typeof link & { onClick: () => void } => link.onClick !== null);

  return (
    <div id={`${idPrefix}-command-center`} className="min-w-0">
      {identityItems.length > 0 && (
        <div className="flex flex-wrap items-center gap-x-5 gap-y-1 mb-3 text-sm text-[rgb(var(--color-text-600))]">
          <span id={`${idPrefix}-identity`} className="contents">
            {identityItems.map((item) => item.href ? (
              <a
                key={item.key}
                href={item.href}
                target={item.key === 'url' ? '_blank' : undefined}
                rel={item.key === 'url' ? 'noreferrer' : undefined}
                className="hover:text-primary-700 hover:underline"
              >
                {item.text}
              </a>
            ) : (
              <span key={item.key}>{item.text}</span>
            ))}
          </span>
        </div>
      )}

      {quickLinks.length > 0 && (
        <nav
          id={`${idPrefix}-quick-links`}
          aria-label={t('clientCommandCenter.quickLinks.label', { defaultValue: 'Quick links' })}
          className="flex flex-wrap items-center gap-2 mb-4"
        >
          {quickLinks.map((link) => (
            <button
              key={link.key}
              id={link.id ?? `${idPrefix}-quick-link-${link.key}`}
              type="button"
              onClick={link.onClick}
              className="rounded-full border border-[rgb(var(--color-border-200))] px-3 py-1 text-sm font-semibold text-primary-700 hover:bg-primary-50"
            >
              {link.label}
            </button>
          ))}
        </nav>
      )}

      {pulseError && (
        <p id={`${idPrefix}-pulse-error`} className="text-sm text-red-600 dark:text-red-400 mb-4">{pulseError}</p>
      )}

      {/* Bento mosaic: a 6-column canvas where tiles earn different widths —
          Concerns full-bleed, Service the hero, halves and thirds below. */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-4 items-start">
        <div className="lg:col-span-2 grid grid-cols-1 sm:grid-cols-2 md:grid-cols-4 lg:grid-cols-6 gap-4">
          {!pulse && !pulseError && (
            <>
              <BentoTileSkeleton id={`${idPrefix}-skeleton-hero`} lines={2} className={SPAN_HERO} />
              <BentoTileSkeleton id={`${idPrefix}-skeleton-side`} lines={2} className={SPAN_THIRD} />
              <BentoTileSkeleton id={`${idPrefix}-skeleton-left`} className={SPAN_HALF} />
              <BentoTileSkeleton id={`${idPrefix}-skeleton-right`} className={SPAN_HALF} />
            </>
          )}

          {pulse && (
            <ConcernsCard
              id={`${idPrefix}-card-concerns`}
              flags={pulse.attention}
              formatMoney={formatMoney}
              onFlagClick={handleFlagClick}
              className={SPAN_FULL}
              t={t}
            />
          )}
          {pulse?.service && (
            <ServiceCard
              id={`${idPrefix}-card-service`}
              data={pulse.service}
              onOpen={focusOpener('tickets')}
              onOpenTicket={(ticketId) => navigateToRef('ticket', ticketId)}
              onNewTicket={onNewTicket}
              onOpenServiceSummary={tabIds.has('service-summary') ? focusOpener('service-summary') : null}
              className={SPAN_HERO}
              t={t}
            />
          )}
          {pulse && (
            <RecordCard
              id={`${idPrefix}-card-record`}
              data={pulse.record}
              onOpen={canUpdateClient ? focusOpener('details') : null}
              onOpenAdditionalInfo={focusOpener('additional-info')}
              onOpenContact={handleOpenContact}
              onOpenContactGroup={handleOpenContactGroup}
              className={pulse.service ? SPAN_THIRD : SPAN_FULL}
              t={t}
            />
          )}
          {!isAlgaDeskMode && pulse?.money && (
            <MoneyCard
              id={`${idPrefix}-card-money`}
              data={pulse.money}
              formatMoney={formatMoney}
              onOpen={focusOpener('billing-dashboard', 'billing')}
              onOpenInvoice={(invoiceId) => navigateToRef('invoice', invoiceId)}
              onOpenBillingSetup={focusOpener('billing')}
              onOpenTaxSettings={focusOpener('tax-settings')}
              className={SPAN_HALF}
              t={t}
            />
          )}
          {!isAlgaDeskMode && pulse?.installBase && (
            <InstallBaseCard
              id={`${idPrefix}-card-install-base`}
              data={pulse.installBase}
              onOpen={focusOpener('equipment', 'assets')}
              // Only when Equipment holds the header action — otherwise the
              // header already opens Assets and the footer link would duplicate it.
              onOpenAssetList={tabIds.has('equipment') ? focusOpener('assets') : null}
              // Only when the Audits tab is registered — it is gated on
              // asset:read, so without it the link would lead to a refusal.
              onOpenAudits={tabIds.has('audits') ? focusOpener('audits') : null}
              onOpenAsset={(assetId) => router.push(`/msp/assets/${assetId}`)}
              className={SPAN_HALF}
              t={t}
            />
          )}
          {!isAlgaDeskMode && getSoftwareSummary && tabIds.has('software') && (
            <SoftwareCard
              id={`${idPrefix}-card-software`}
              clientId={clientId}
              getSummary={getSoftwareSummary}
              onOpen={focusOpener('software')}
              className={SPAN_HALF}
              initial={initialSoftware}
              t={t}
            />
          )}
          {pulse && (
            <PeopleCard
              id={`${idPrefix}-card-people`}
              data={pulse.people}
              onOpen={focusOpener('contacts')}
              onOpenContact={handleOpenContact}
              onAddContact={onAddContact}
              className={SPAN_HALF}
              t={t}
            />
          )}
          {pulse && (
            <LocationsCard
              id={`${idPrefix}-card-locations`}
              locations={pulse.locations}
              onManage={onManageLocations}
              className={SPAN_HALF}
              t={t}
            />
          )}
          {pulse?.documents && (
            <DocumentsCard
              id={`${idPrefix}-card-documents`}
              data={pulse.documents}
              onOpen={focusOpener('documents')}
              className={SPAN_THIRD}
              t={t}
            />
          )}
          {pulse && (
            <NotesCard
              id={`${idPrefix}-card-notes`}
              data={pulse.notes}
              onOpen={focusOpener('notes')}
              className={SPAN_THIRD}
              t={t}
            />
          )}
          {/* W5: the full survey card earns its grid slot only with real
              responses — an empty one said "no data" four ways. */}
          {pulse && surveySummary && (
            surveySummary.totalResponses > 0 ? (
              <div id={`${idPrefix}-card-csat`} className={`min-w-0 ${SPAN_THIRD}`}>
                {renderSurveySummaryCard({ summary: surveySummary })}
              </div>
            ) : (
              <BentoTile id={`${idPrefix}-card-csat`} className={`${SPAN_THIRD} self-start`}>
                <BentoTileEmpty id={`${idPrefix}-card-csat-empty`}>
                  {t('clientCommandCenter.csatEmpty', { defaultValue: 'No survey responses yet.' })}
                </BentoTileEmpty>
              </BentoTile>
            )
          )}
        </div>

        <div className="lg:col-span-1 min-w-0 lg:sticky lg:top-4">
          <ClientTimelinePanel
            idPrefix={idPrefix}
            clientId={clientId}
            formatMoney={formatMoney}
            onEventClick={handleTimelineEventClick}
            isAlgaDeskMode={isAlgaDeskMode}
            initial={initialTimeline}
            t={t}
          />
        </div>
      </div>

      <FocusViewHost
        idPrefix={idPrefix}
        tabs={tabs}
        activeTabId={focusTabId}
        onSelectTab={openFocus}
        onClose={closeFocus}
        t={t}
      />

      <ConfirmationDialog
        id={`${idPrefix}-discard-confirm`}
        isOpen={confirmDiscardOpen}
        onClose={() => setConfirmDiscardOpen(false)}
        onConfirm={() => {
          setConfirmDiscardOpen(false);
          if (focusedRecordDirty) onDiscardRecordChanges();
          focusedTab?.onDiscardUnsavedChanges?.();
          deepLinkConsumedRef.current = true;
          setFocusTabId(null);
          onTabUrlChange(null);
        }}
        title={t('clientCommandCenter.discardTitle', { defaultValue: 'Unsaved changes' })}
        message={focusedRecordDirty
          ? t('clientCommandCenter.discardMessage', {
            defaultValue: 'You have unsaved client record changes. Close and discard them?',
          })
          : t('clientCommandCenter.discardFeatureMessage', {
            defaultValue: 'You have unsaved changes in this view. Close and discard them?',
          })}
        confirmLabel={t('clientCommandCenter.discardConfirm', { defaultValue: 'Discard changes' })}
        cancelLabel={t('clientCommandCenter.discardCancel', { defaultValue: 'Keep editing' })}
      />
    </div>
  );
}
