import { getConfiguredInventoryTenantCurrency, listVendors } from '@alga-psa/inventory/actions';
import { VendorsManager } from '@alga-psa/inventory/components';
import { getSession } from '@alga-psa/auth';
import { getErrorMessage, isActionMessageError, isActionPermissionError } from '@alga-psa/ui/lib/errorHandling';
import { redirect } from 'next/navigation';
import type { IVendor } from '@alga-psa/types';
import type { Metadata } from 'next';
import { getServerTranslation } from '@alga-psa/ui/lib/i18n/serverOnly';
import { enforceServerProductRoute } from '@/lib/serverProductRouteGuard';

export async function generateMetadata(): Promise<Metadata> {
  const { t } = await getServerTranslation(undefined, 'metadata');

  return {
    title: t('msp.inventory.vendors.title', { defaultValue: 'Vendors' }),
  };
}

export default async function VendorsPage() {
  const boundary = await enforceServerProductRoute({ pathname: '/msp/inventory/vendors', scope: 'msp' });
  if (boundary) {
    return boundary;
  }

  const session = await getSession();
  if (!session?.user) {
    redirect('/auth/msp/signin');
  }

  let initialVendors: IVendor[] = [];
  let defaultCurrencyCode: string | null = null;
  try {
    const result = await listVendors({});
    if (isActionMessageError(result) || isActionPermissionError(result)) {
      console.error('Failed to load vendors:', getErrorMessage(result));
    } else {
      initialVendors = result;
    }
  } catch (error) {
    console.error('Failed to load vendors:', error);
  }
  try {
    defaultCurrencyCode = await getConfiguredInventoryTenantCurrency();
  } catch (error) {
    console.error('Failed to load inventory default currency:', error);
  }

  return <VendorsManager initialVendors={initialVendors} defaultCurrencyCode={defaultCurrencyCode} />;
}

export const dynamic = 'force-dynamic';
