import type { Metadata } from 'next';
import { notFound, redirect } from 'next/navigation';
import { getSession } from '@alga-psa/auth';
import { getHolderEquipment } from '@alga-psa/assets/actions/holderEquipmentActions';
import { HolderEquipmentSheet } from '@alga-psa/assets/components/equipment/HolderEquipmentSheet';
import { isEquipmentHolderKind } from '@alga-psa/shared/models/holderEquipmentModel';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import {
  getErrorMessage,
  isActionMessageError,
  isActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import { getServerTranslation } from '@alga-psa/ui/lib/i18n/serverOnly';
import { enforceServerProductRoute } from '@/lib/serverProductRouteGuard';

interface EquipmentSheetPageProps {
  params: Promise<{ holderKind: string; holderId: string }>;
}

export async function generateMetadata({ params }: EquipmentSheetPageProps): Promise<Metadata> {
  const { t } = await getServerTranslation(undefined, 'msp/assets');
  try {
    const { holderKind, holderId } = await params;
    if (isEquipmentHolderKind(holderKind)) {
      const result = await getHolderEquipment(holderKind, holderId);
      if (!isActionPermissionError(result) && !isActionMessageError(result)) {
        return {
          title: t('holderEquipment.sheet.title', {
            defaultValue: 'Equipment Held — {{name}}',
            name: result.holder.holder_name,
          }),
        };
      }
    }
  } catch (error) {
    console.error('[equipment-sheet] Failed to resolve metadata title:', error);
  }
  return {
    title: t('holderEquipment.sheet.fallbackTitle', { defaultValue: 'Equipment Held' }),
  };
}

export default async function HolderEquipmentSheetPage({ params }: EquipmentSheetPageProps) {
  const boundary = await enforceServerProductRoute({
    pathname: '/msp/assets/equipment-sheet',
    scope: 'msp',
  });
  if (boundary) {
    return boundary;
  }

  const session = await getSession();
  if (!session?.user) {
    redirect('/auth/msp/signin');
  }

  const { holderKind, holderId } = await params;
  if (!isEquipmentHolderKind(holderKind)) {
    return notFound();
  }

  const result = await getHolderEquipment(holderKind, holderId);

  if (isActionPermissionError(result)) {
    const { t } = await getServerTranslation(undefined, 'common');
    return (
      <div className="p-6">
        <Alert variant="destructive">
          <AlertDescription>
            <p className="font-semibold">{t('status.error', { defaultValue: 'Error' })}</p>
            <p>{getErrorMessage(result)}</p>
          </AlertDescription>
        </Alert>
      </div>
    );
  }

  if (isActionMessageError(result)) {
    return notFound();
  }

  const backHref = holderKind === 'contact'
    ? `/msp/contacts/${encodeURIComponent(holderId)}`
    : holderKind === 'user'
      ? '/msp/profile?tab=equipment'
      : result.holder.client_id
        ? `/msp/clients/${encodeURIComponent(result.holder.client_id)}`
        : '/msp/clients';

  return <HolderEquipmentSheet equipment={result} backHref={backHref} />;
}

export const dynamic = 'force-dynamic';
