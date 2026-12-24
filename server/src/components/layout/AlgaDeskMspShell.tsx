'use client';

import React, { useState } from 'react';
import { usePathname, useSearchParams } from 'next/navigation';
import SidebarWithFeatureFlags from './SidebarWithFeatureFlags';
import Header from './Header';
import Body from './Body';
import { PlatformNotificationBanner } from './PlatformNotificationBanner';
import { IntegrationHealthBanner } from '@alga-psa/integrations/components/IntegrationHealthBanner';
import { DrawerProvider, DrawerOutlet } from '@alga-psa/ui';
import GlobalShortcutLayer from './GlobalShortcutLayer';
import { MspDocumentsCrossFeatureProvider } from '@alga-psa/msp-composition/documents/MspDocumentsCrossFeatureProvider';
import { AlgaDeskClientCrossFeatureProvider } from '@alga-psa/msp-composition/clients/AlgaDeskClientCrossFeatureProvider';
import { MspClientTagsProvider } from '@alga-psa/msp-composition/clients/MspClientTagsProvider';
import { StaleActionBanner } from '@alga-psa/ui/components/StaleActionBanner';

interface AlgaDeskMspShellProps {
  children: React.ReactNode;
  initialSidebarCollapsed?: boolean;
  /** Rendered across the top of the content column, above the header. */
  topBanner?: React.ReactNode;
}

export default function AlgaDeskMspShell({
  children,
  initialSidebarCollapsed = false,
  topBanner,
}: AlgaDeskMspShellProps): React.JSX.Element {
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const [sidebarCollapsed, setSidebarCollapsed] = useState(initialSidebarCollapsed);
  const [modeOverride, setModeOverride] = useState<'main' | 'settings' | null>(null);

  const modeForPath = (path: string): 'main' | 'settings' => {
    return path.startsWith('/msp/settings') ? 'settings' : 'main';
  };

  const defaultSidebarMode = modeForPath(pathname ?? '/');
  const sidebarMode = modeOverride ?? defaultSidebarMode;
  const sidebarOpen = !sidebarCollapsed;

  const setSidebarOpen: React.Dispatch<React.SetStateAction<boolean>> = (open) => {
    if (typeof open === 'function') {
      setSidebarCollapsed((prev) => !open(!prev));
      return;
    }
    setSidebarCollapsed(!open);
  };

  const handleBackToMain = () => {
    setModeOverride('main');
  };
  const setRightSidebarOpen: React.Dispatch<React.SetStateAction<boolean>> = () => undefined;

  const handleMenuItemClick = (href?: string) => {
    if (!href) return;
    const [targetPath] = href.split('?');
    if (pathname !== targetPath) return;
    const nextMode = modeForPath(targetPath);
    setModeOverride(nextMode === 'main' ? null : nextMode);
  };

  React.useEffect(() => {
    setModeOverride(null);
  }, [pathname, searchParams]);

  return (
    <DrawerProvider>
      <MspDocumentsCrossFeatureProvider>
        <AlgaDeskClientCrossFeatureProvider>
          <MspClientTagsProvider>
      <div className="fixed inset-0 flex overflow-hidden app-shell-ground" data-product-shell="algadesk">
        <SidebarWithFeatureFlags
          sidebarOpen={sidebarOpen}
          setSidebarOpen={setSidebarOpen}
          mode={sidebarMode}
          onBackToMain={handleBackToMain}
          onMenuItemClick={handleMenuItemClick}
        />
        <div className="flex-1 flex flex-col overflow-hidden">
          {topBanner}
          <Header
            sidebarOpen={sidebarOpen}
            setSidebarOpen={setSidebarOpen}
            rightSidebarOpen={false}
            setRightSidebarOpen={setRightSidebarOpen}
          />
          <PlatformNotificationBanner />
          <IntegrationHealthBanner />
          <StaleActionBanner />
          <main className={`flex-1 overflow-hidden flex ${sidebarMode !== 'main' ? 'pt-0 pl-0 pr-shell-x' : 'pt-shell-top px-shell-x'}`}>
            <Body>{children}</Body>
          </main>
        </div>
      </div>
      <DrawerOutlet />
      <GlobalShortcutLayer navAssetsEnabled={false} />
          </MspClientTagsProvider>
        </AlgaDeskClientCrossFeatureProvider>
      </MspDocumentsCrossFeatureProvider>
    </DrawerProvider>
  );
}
