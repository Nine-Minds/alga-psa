'use client';

import type { ReactNode } from 'react';
import { useProduct } from '@/context/ProductContext';
import { DrawerOutlet } from '@alga-psa/ui';
import { MspClientDrawerProvider } from '@alga-psa/msp-composition/clients/MspClientDrawerProvider';
import { wrapWorkspaceDrawerContent } from './workspaceDrawerContent';

export default function DirectoryListProviders({ children }: { children: ReactNode }) {
  const { isAlgaDesk } = useProduct();
  if (isAlgaDesk) return children;
  return (
    <MspClientDrawerProvider>
      {children}
      <DrawerOutlet wrapContent={wrapWorkspaceDrawerContent} />
    </MspClientDrawerProvider>
  );
}
