'use client';

/**
 * Lazily-loaded heavy components for MspClientCrossFeatureProvider (kept separate so
 * tests/consumers of that provider only resolve the targets it uses).
 *
 * The providers are mounted in WorkspaceProviders on every MSP page, so any
 * static import here lands in every page's script payload (editor/billing/etc).
 * These components are only rendered inside specific views, so they are loaded
 * with next/dynamic and fetched when first rendered.
 *
 * - Dialogs / drawer content (opened after a user action) use ssr:false.
 * - Inline tab/page content keeps SSR (default) so first paint is unchanged;
 *   next/dynamic still code-splits it into its own chunk.
 */
import React from 'react';
import dynamic from 'next/dynamic';

const InlineFallback = () => <div className="min-h-[96px] animate-pulse rounded bg-[rgb(var(--color-border-100))]" aria-hidden="true" />;

export const LazyEmailBlocklist = dynamic(
  () => import('@alga-psa/integrations/components/email/admin/EmailBlocklist').then((m) => m.EmailBlocklist),
  { ssr: false }
);
export const LazyQuickAddTicket = dynamic(
  () => import('@alga-psa/tickets/components/QuickAddTicket').then((m) => m.QuickAddTicket),
  { ssr: false }
);
export const LazyContractWizard = dynamic(
  () => import('@alga-psa/billing/components/billing-dashboard/contracts/ContractWizard').then((m) => m.ContractWizard),
  { ssr: false }
);
export const LazyContractDialog = dynamic(
  () => import('@alga-psa/billing/components/billing-dashboard/contracts/ContractDialog').then((m) => m.ContractDialog),
  { ssr: false }
);
export const LazyClientOpportunitiesTab = dynamic(
  () => import('@alga-psa/opportunities/components').then((m) => m.ClientOpportunitiesTab),
  { loading: InlineFallback }
);
export const LazyTicketDetails = dynamic(
  () => import('@alga-psa/tickets/components/ticket/TicketDetails'),
  { ssr: false, loading: InlineFallback }
);
export const LazyInteractionDetails = dynamic(
  () => import('@alga-psa/clients/components/interactions/InteractionDetails'),
  { ssr: false, loading: InlineFallback }
);
export const LazyOpportunityDetailHost = dynamic(
  () => import('@alga-psa/opportunities/components').then((m) => m.OpportunityDetailHost),
  { ssr: false, loading: InlineFallback }
);
export const LazyHourBlocksSection = dynamic(
  () => import('@alga-psa/billing/components/hour-blocks/HourBlocksSection'),
  { loading: InlineFallback }
);
export const LazySpendByBillingProfileReport = dynamic(
  () => import('@alga-psa/billing/components/billing-dashboard/reports/SpendByBillingProfileReport').then((m) => m.SpendByBillingProfileReport),
  { loading: InlineFallback }
);
export const LazyUnresolvedChargeReview = dynamic(
  () => import('@alga-psa/billing/components/billing-dashboard/UnresolvedChargeReview').then((m) => m.UnresolvedChargeReview),
  { loading: InlineFallback }
);
export const LazyMspClientTickets = dynamic(() => import('./clients/MspClientTickets'), { loading: InlineFallback });
export const LazyMspContactTickets = dynamic(() => import('./clients/MspContactTickets'), { loading: InlineFallback });
export const LazyMspClientAssets = dynamic(() => import('./clients/MspClientAssets'), { loading: InlineFallback });
export const LazyMspAssetAudits = dynamic(
  () => import('./assets/MspAssetAudits').then((m) => m.MspAssetAudits),
  { loading: InlineFallback }
);
export const LazyClientServiceSummaryTab = dynamic(
  () => import('./reports/ClientServiceSummaryReport').then((m) => m.ClientServiceSummaryTab),
  { loading: InlineFallback }
);
export const LazyHolderEquipmentSection = dynamic(
  () => import('@alga-psa/assets/components/equipment/HolderEquipmentSection').then((m) => m.HolderEquipmentSection),
  { loading: InlineFallback }
);
export const LazyMspRecurringTicketsClientSection = dynamic(
  () => import('./tickets/MspRecurringTickets').then((m) => m.MspRecurringTicketsClientSection),
  { loading: InlineFallback }
);
export const LazyClientSurveySummaryCard = dynamic(
  () => import('@alga-psa/surveys/components/ClientSurveySummaryCard')
);

// ---- Documents (SSR preserved; split out of the always-loaded provider) ----
