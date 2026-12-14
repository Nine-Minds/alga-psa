'use client';

import { lazy, Suspense, type ReactNode } from 'react';
import LoadingIndicator from '@alga-psa/ui/components/LoadingIndicator';

const WorkspaceProviders = lazy(() => import('@/components/layout/WorkspaceProviders'));

// For lean pages whose drawers show full records: the workspace stack loads with the first drawer, not the page.
export function wrapWorkspaceDrawerContent(content: ReactNode) {
  return (
    <Suspense fallback={<LoadingIndicator />}>
      <WorkspaceProviders includeDrawerOutlet={false}>{content}</WorkspaceProviders>
    </Suspense>
  );
}
