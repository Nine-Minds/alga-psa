'use client';

import Link from 'next/link';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { ListPageHeading, ListPage } from '@alga-psa/ui/components/ListToolbar';

/** What Customer Tickets shows once the release boundary resolves to unavailable. */
export default function CustomerTicketsUnavailable() {
  const { t } = useTranslation('msp/licensing');
  return (
    <ListPage id="customer-tickets-unavailable">
      <ListPageHeading
        title={t('coManaged.customerTickets.title', 'Customer tickets')}
        subtitle={
          <>
            {t('coManaged.customerTickets.unavailable', 'This view is not available for your account yet.')}{' '}
            <Link href="/msp/tickets" className="text-primary underline">{t('coManaged.customerTickets.allTickets', 'All tickets')}</Link>
          </>
        }
      />
    </ListPage>
  );
}
