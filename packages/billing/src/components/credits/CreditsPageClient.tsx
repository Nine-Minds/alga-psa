'use client';

import Link from 'next/link';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { ListPage, ListPageHeading } from '@alga-psa/ui/components/ListToolbar';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import {
  getErrorMessage,
  isActionMessageError,
  isActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import type { ICreditExpirationSettings } from '@alga-psa/types';
import AddCreditButton from './AddCreditButton';
import CreditsTable from './CreditsTable';

interface CreditsPageClientProps {
  settings: ICreditExpirationSettings | { actionError: string } | { permissionError: string };
}

const isCreditExpirationSettingsError = (
  settings: CreditsPageClientProps['settings'],
): settings is { actionError: string } | { permissionError: string } =>
  isActionMessageError(settings) || isActionPermissionError(settings);

function ExpirationCaption({ settings }: { settings: ICreditExpirationSettings }) {
  const { t } = useTranslation('msp/credits');
  const reminders = settings.credit_expiration_notification_days?.join(', ');

  return (
    <>
      {settings.enable_credit_expiration
        ? t('settings.captionEnabled', {
            days: settings.credit_expiration_days,
            defaultValue: 'Credit expiration: {{days}} days',
          })
        : t('settings.captionDisabled', { defaultValue: 'Credit expiration: off' })}
      {settings.enable_credit_expiration && reminders
        ? ` · ${t('settings.captionReminders', { reminders, defaultValue: 'reminders {{reminders}} days before' })}`
        : ''}
      {' · '}
      <Link href="/msp/settings/billing" className="text-[rgb(var(--color-primary-600))] hover:underline">
        {t('settings.editInSettings', { defaultValue: 'Edit in billing settings' })}
      </Link>
    </>
  );
}

export default function CreditsPageClient({ settings }: CreditsPageClientProps) {
  const { t } = useTranslation('msp/credits');

  const settingsError = isCreditExpirationSettingsError(settings);

  return (
    <ListPage edge="shell">
      <ListPageHeading
        title={t('page.title', { defaultValue: 'Credit management' })}
        summary={settingsError ? undefined : <ExpirationCaption settings={settings} />}
        actions={<AddCreditButton />}
      />

      {settingsError && (
        <Alert variant="destructive" className="mb-block">
          <AlertDescription>
            {t('settings.loadErrorPrefix', { defaultValue: 'Error loading credit expiration settings:' })}{' '}
            {getErrorMessage(settings)}
          </AlertDescription>
        </Alert>
      )}

      <CreditsTable />
    </ListPage>
  );
}
