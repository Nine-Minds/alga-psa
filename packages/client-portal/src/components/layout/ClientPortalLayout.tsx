'use client';

import { ReactNode, useEffect, useMemo, useState } from 'react';
import { usePathname } from 'next/navigation';
import { signOut } from 'next-auth/react';
import { getCurrentUser } from '@alga-psa/user-composition/actions';
import { useContactAvatar } from '@alga-psa/user-composition/hooks';
import type { IUserWithRoles, ProductCode } from '@alga-psa/types';
import {
  checkClientPortalPermissions,
  getSignOutTenantSlug,
} from '@alga-psa/client-portal/actions';
import { useBranding } from '@alga-psa/tenancy/components';
import { DrawerProvider, DrawerOutlet } from '@alga-psa/ui';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';

import { ClientPortalSidebar } from './ClientPortalSidebar';
import { ClientPortalTopBar } from './ClientPortalTopBar';
import { ClientPortalUserMenu } from './ClientPortalUserMenu';
import {
  ClientPortalPageProvider,
  useClientPortalHeader,
} from './ClientPortalPageContext';
import { resolveClientPortalTitleKey } from './clientPortalRouteTitles';
import type { PortalNotice } from '../../lib/clientPortalNoticesPortalDb';

interface ClientPortalLayoutProps {
  children: ReactNode;
  productCode?: ProductCode;
  appointmentsEnabled?: boolean;
  initialSidebarCollapsed?: boolean;
  notices?: PortalNotice[];
}

function LayoutShell({
  children,
  productCode,
  appointmentsEnabled,
  initialSidebarCollapsed,
  notices,
}: {
  children: ReactNode;
  productCode: ProductCode;
  appointmentsEnabled: boolean;
  initialSidebarCollapsed: boolean;
  notices: PortalNotice[];
}) {
  const [userData, setUserData] = useState<IUserWithRoles | null>(null);
  const [permissions, setPermissions] = useState({
    hasClientReadAccess: false,
    hasBillingAccess: false,
    hasUserManagementAccess: false,
    hasVisibilityGroupAccess: false,
    hasAccountAccess: false,
    hasProjectAccess: false,
    hasDocumentAccess: false,
    hasWarrantyReportAccess: false,
    hasAuditReportAccess: false,
    hasServiceSummaryReportAccess: false,
    isLicenseDistributor: false,
    hasClientAssetScope: false,
  });
  const [permissionsLoaded, setPermissionsLoaded] = useState(false);
  const { branding } = useBranding();
  const { header } = useClientPortalHeader();
  const pathname = usePathname();
  const { t } = useTranslation('client-portal');

  const { avatarUrl } = useContactAvatar(
    userData?.contact_id ?? undefined,
    userData?.tenant,
  );

  const handleSignOut = async () => {
    let callbackUrl = '/auth/client-portal/signin';
    const tenantSlug = await getSignOutTenantSlug();
    if (tenantSlug) {
      callbackUrl = `/auth/client-portal/signin?tenant=${encodeURIComponent(tenantSlug)}`;
    }
    signOut({ callbackUrl });
  };

  useEffect(() => {
    let mounted = true;
    (async () => {
      try {
        const user = await getCurrentUser();
        if (!mounted) return;
        if (user) {
          setUserData(user);
          const perms = await checkClientPortalPermissions();
          if (!mounted) return;
          setPermissions({
            hasClientReadAccess: perms.hasClientReadAccess,
            hasBillingAccess: perms.hasBillingAccess,
            hasUserManagementAccess: perms.hasUserManagementAccess,
            hasVisibilityGroupAccess: perms.hasVisibilityGroupAccess,
            hasAccountAccess: perms.hasAccountAccess,
            hasProjectAccess: perms.hasProjectAccess,
            hasDocumentAccess: perms.hasDocumentAccess,
            hasWarrantyReportAccess: perms.hasWarrantyReportAccess,
            hasAuditReportAccess: perms.hasAuditReportAccess,
            hasServiceSummaryReportAccess: perms.hasServiceSummaryReportAccess,
            isLicenseDistributor: perms.isLicenseDistributor,
            hasClientAssetScope: perms.hasClientAssetScope,
          });
        }
      } finally {
        if (mounted) setPermissionsLoaded(true);
      }
    })();
    return () => {
      mounted = false;
    };
  }, []);

  const defaultBreadcrumb = useMemo(() => {
    return branding?.clientName ? branding.clientName.toUpperCase() : '';
  }, [branding?.clientName]);

  const defaultTitle = useMemo(() => {
    const key = resolveClientPortalTitleKey(pathname);
    return key ? t(key) : '';
  }, [pathname, t]);

  return (
    <div className="flex min-h-screen app-shell-ground" data-product-shell={productCode}>
      <ClientPortalSidebar
        productCode={productCode}
        permissions={{
          hasClientReadAccess: permissions.hasClientReadAccess,
          hasBillingAccess: permissions.hasBillingAccess,
          hasUserManagementAccess: permissions.hasUserManagementAccess,
          hasVisibilityGroupAccess: permissions.hasVisibilityGroupAccess,
          hasProjectAccess: permissions.hasProjectAccess,
          hasDocumentAccess: permissions.hasDocumentAccess,
          hasWarrantyReportAccess: permissions.hasWarrantyReportAccess,
          hasAuditReportAccess: permissions.hasAuditReportAccess,
          hasServiceSummaryReportAccess: permissions.hasServiceSummaryReportAccess,
          isLicenseDistributor: permissions.isLicenseDistributor,
          hasClientAssetScope: permissions.hasClientAssetScope,
        }}
        permissionsLoaded={permissionsLoaded}
        appointmentsEnabled={appointmentsEnabled}
        initialCollapsed={initialSidebarCollapsed}
      />

      <div className="flex min-h-screen flex-1 flex-col min-w-0">
        <ClientPortalTopBar
          breadcrumb={header.breadcrumb ?? defaultBreadcrumb}
          title={header.title ?? defaultTitle}
          primaryAction={header.primaryAction}
          notices={notices}
          userMenu={
            <ClientPortalUserMenu
              userData={userData}
              avatarUrl={avatarUrl}
              hasAccountAccess={permissions.hasAccountAccess}
              onSignOut={handleSignOut}
            />
          }
        />
        <main className="flex-1 w-full px-page-edge pt-page-top pb-page-edge flex flex-col min-h-0">
          {children}
        </main>
      </div>
    </div>
  );
}

export default function ClientPortalLayout({
  children,
  productCode = 'psa',
  appointmentsEnabled = true,
  initialSidebarCollapsed = false,
  notices = [],
}: ClientPortalLayoutProps) {
  return (
    <DrawerProvider>
      <ClientPortalPageProvider>
        <LayoutShell
          productCode={productCode}
          appointmentsEnabled={appointmentsEnabled}
          initialSidebarCollapsed={initialSidebarCollapsed}
          notices={notices}
        >
          {children}
        </LayoutShell>
      </ClientPortalPageProvider>
      <DrawerOutlet />
    </DrawerProvider>
  );
}
