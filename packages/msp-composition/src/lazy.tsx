'use client';

/**
 * Lazily-loaded heavy components used by the Msp*CrossFeatureProvider files.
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


export { LazyQuickAddTicket, LazyTicketDetails, LazyInteractionDetails } from './lazyClients';

// ---- Dialogs / drawer content (client-only) ----
export const LazyTaskEdit = dynamic(
  () => import('@alga-psa/projects/components/TaskEdit'),
  { ssr: false, loading: InlineFallback }
);
export const LazyConvertAdHocToProjectTaskDialog = dynamic(
  () => import('@alga-psa/projects/components/ConvertAdHocToProjectTaskDialog'),
  { ssr: false }
);
export const LazyProjectMaterialsDrawer = dynamic(
  () => import('@alga-psa/projects/components/ProjectMaterialsDrawer'),
  { ssr: false, loading: InlineFallback }
);
export const LazyEntryPopup = dynamic(
  () => import('@alga-psa/scheduling/components/schedule/EntryPopup'),
  { ssr: false, loading: InlineFallback }
);
export const LazyTimeEntryDialog = dynamic(
  () => import('@alga-psa/scheduling/components/time-management/time-entry/time-sheet/TimeEntryDialog'),
  { ssr: false }
);
export const LazyQuickAddContact = dynamic(
  () => import('@alga-psa/clients/components/contacts/QuickAddContact'),
  { ssr: false }
);
export const LazyQuickAddClient = dynamic(
  () => import('@alga-psa/clients/components/clients/QuickAddClient'),
  { ssr: false }
);
export const LazyClientQuickView = dynamic(
  () => import('@alga-psa/clients/components/clients/ClientQuickView'),
  { ssr: false, loading: InlineFallback }
);

// ---- Inline content (SSR preserved, code-split) ----
export const LazyProjectBillingView = dynamic(
  () => import('@alga-psa/billing/components/project-billing/ProjectBillingView'),
  { loading: InlineFallback }
);
export const LazyProjectPaymentWarningBanner = dynamic(
  () => import('@alga-psa/billing/components/project-billing/ProjectPaymentWarningBanner')
);
export const LazyProjectBilledBar = dynamic(
  () => import('@alga-psa/billing/components/project-billing/ProjectBilledBar')
);
export const LazyDocuments = dynamic(() => import('@alga-psa/documents/components/Documents'), { loading: InlineFallback });
export const LazyDocumentUpload = dynamic(() => import('@alga-psa/documents/components/DocumentUpload'), { loading: InlineFallback });
export const LazyDocumentSelector = dynamic(() => import('@alga-psa/documents/components/DocumentSelector'), { loading: InlineFallback });
export const LazyFolderSelectorModal = dynamic(() => import('@alga-psa/documents/components/FolderSelectorModal'), { ssr: false });
export const LazyDocumentStorageCard = dynamic(() => import('@alga-psa/documents/components/DocumentStorageCard'), { loading: InlineFallback });
export const LazyDocumentViewer = dynamic(
  () => import('@alga-psa/documents/components/DocumentViewer').then((m) => m.DocumentViewer),
  { loading: InlineFallback }
);
export const LazyCustodyEventPhotos = dynamic(
  () => import('./assets/CustodyEventPhotos').then((m) => m.CustodyEventPhotos),
  { ssr: false }
);
