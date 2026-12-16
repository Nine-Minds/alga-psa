import type { Metadata } from 'next';
import { redirect } from 'next/navigation';
import { getServerTranslation } from '@alga-psa/ui/lib/i18n/serverOnly';
import { ClientCheckoutLedgerPage } from '@alga-psa/client-portal/components';
import { getClientCheckoutLedgerAccess } from '@alga-psa/client-portal/actions';

export async function generateMetadata(): Promise<Metadata> {
  const { t } = await getServerTranslation(undefined, 'metadata');

  return {
    title: t('clientPortal.checkouts.title', { defaultValue: 'Checkouts' }),
  };
}

/**
 * S40: read-only checkout ledger. The `asset-checkout` flag and client asset scope are both checked on the
 * server; anyone else is sent back to the dashboard, as if the page did not exist.
 */
export default async function CheckoutsPage() {
  const access = await getClientCheckoutLedgerAccess().catch(() => ({ allowed: false }));
  if (!access.allowed) {
    redirect('/client-portal/dashboard');
  }
  return <ClientCheckoutLedgerPage />;
}
