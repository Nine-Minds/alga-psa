'use client';

import Link from 'next/link';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { PageHeader } from '@alga-psa/ui/components/PageHeader';

/** What Customer Tickets shows once the release boundary resolves to unavailable. */
export default function CustomerTicketsUnavailable() {
  const { t } = useTranslation('msp/licensing');
  return (
    <div id="customer-tickets-unavailable" className="p-6">
      <PageHeader
        title={t('coManaged.customerTickets.title', 'Customer tickets')}
        subtitle={
          <>
            {t('coManaged.customerTickets.unavailable', 'This view is not available for your account yet.')}{' '}
            <Link href="/msp/tickets" className="text-primary underline">{t('coManaged.customerTickets.allTickets', 'All tickets')}</Link>
          </>
        }
      />
    </div>
  );
}
