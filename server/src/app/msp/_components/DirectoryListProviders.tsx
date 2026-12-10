'use client';

import { lazy, Suspense, type ReactNode } from 'react';
import { useProduct } from '@/context/ProductContext';
import { DrawerOutlet } from '@alga-psa/ui';
import LoadingIndicator from '@alga-psa/ui/components/LoadingIndicator';
import { MspClientDrawerProvider } from '@alga-psa/msp-composition/clients/MspClientDrawerProvider';

const WorkspaceProviders = lazy(() => import('@/components/layout/WorkspaceProviders'));

function wrapDrawerContent(content: ReactNode) {
  return (
    <Suspense fallback={<LoadingIndicator />}>
      <WorkspaceProviders includeDrawerOutlet={false}>{content}</WorkspaceProviders>
    </Suspense>
  );
}

export default function DirectoryListProviders({ children }: { children: ReactNode }) {
  const { isAlgaDesk } = useProduct();
  if (isAlgaDesk) return children;
  return (
    <MspClientDrawerProvider>
      {children}
      <DrawerOutlet wrapContent={wrapDrawerContent} />
    </MspClientDrawerProvider>
  );
}
