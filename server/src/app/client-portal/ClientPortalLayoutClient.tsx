"use client";

import { AppSessionProvider } from "@alga-psa/auth/client";
import { ClientPortalLayout } from "@alga-psa/client-portal/components";
import { I18nWrapper } from "@alga-psa/tenancy/components";
import { PostHogUserIdentifier } from "@alga-psa/ui/components/analytics/PostHogUserIdentifier";
import { CurrencyFormatProvider, DateFormatProvider } from "@alga-psa/ui/lib";
import { BrandingProvider } from "@alga-psa/tenancy/components";
import type { Session } from "next-auth";
import type { TenantBranding } from "@alga-psa/tenancy/actions";
import type { SupportedLocale } from "@alga-psa/core/i18n/config";
import type { CountryDateFormat } from "@alga-psa/core/i18n/countryDateFormat";
import type { ProductCode } from "@alga-psa/types";
import type { PortalNotice } from "@alga-psa/client-portal/lib/clientPortalNoticesPortalDb";
import { ClientPortalDocumentsProvider } from "./ClientPortalDocumentsProvider";
import { usePathname } from "next/navigation";
import { resolveProductRouteBehavior } from "@/lib/productSurfaceRegistry";
import { ProductRouteBoundary } from "@/components/product/ProductRouteBoundary";
import { CoManagedRequesterTaskProvider } from "@/components/co-managed/CoManagedRequesterTaskConversation";

interface Props {
  children: React.ReactNode;
  session: Session | null;
  branding: TenantBranding | null;
  productCode: ProductCode;
  appointmentsEnabled?: boolean;
  /** Tenant default currency (default_billing_settings) for CurrencyFormatProvider. */
  currencyCode?: string;
  /** Date shape resolved from the client's own country, for DateFormatProvider. */
  dateFormat?: CountryDateFormat | null;
  initialLocale?: SupportedLocale | null;
  initialSidebarCollapsed?: boolean;
  /** Live notices for this user, loaded once by the server layout. */
  notices?: PortalNotice[];
}

export function ClientPortalLayoutClient({
  children,
  session,
  branding,
  productCode,
  appointmentsEnabled = true,
  currencyCode,
  dateFormat,
  initialLocale,
  initialSidebarCollapsed = false,
  notices = [],
}: Props) {
  const pathname = usePathname();
  const routeBehavior = resolveProductRouteBehavior(productCode, pathname);

  return (
    <AppSessionProvider session={session}>
      <PostHogUserIdentifier />
      <I18nWrapper portal="client" initialLocale={initialLocale || undefined}>
        <CurrencyFormatProvider currencyCode={currencyCode || 'USD'}>
        <DateFormatProvider dateFormat={dateFormat}>
        <BrandingProvider initialBranding={branding}>
          <ClientPortalDocumentsProvider>
          <CoManagedRequesterTaskProvider>
            <ClientPortalLayout
              productCode={productCode}
              appointmentsEnabled={appointmentsEnabled}
              initialSidebarCollapsed={initialSidebarCollapsed}
              notices={notices}
            >
              {productCode === 'algadesk' && routeBehavior !== 'allowed'
                ? <ProductRouteBoundary behavior={routeBehavior} scope="client-portal" />
                : children}
            </ClientPortalLayout>
          </CoManagedRequesterTaskProvider>
          </ClientPortalDocumentsProvider>
        </BrandingProvider>
        </DateFormatProvider>
        </CurrencyFormatProvider>
      </I18nWrapper>
    </AppSessionProvider>
  );
}
