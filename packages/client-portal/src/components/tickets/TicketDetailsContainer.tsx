'use client';

import React from 'react';
import { useRouter } from 'next/navigation';
import BackNav from '@alga-psa/ui/components/BackNav';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import type { IStatus, ProductCode } from '@alga-psa/types';
import type { ClientTicketDetailResponse } from '../../actions/client-portal-actions/clientTicketProjection';
import { TicketDetails } from './TicketDetails';

interface TicketDetailsContainerProps {
  ticketId: string;
  ticketData: ClientTicketDetailResponse;
  statuses: IStatus[];
  productCode?: ProductCode;
}

export default function TicketDetailsContainer({ ticketId, ticketData, statuses, productCode = 'psa' }: TicketDetailsContainerProps) {
  const router = useRouter();
  const { t } = useTranslation('features/tickets');

  const handleClose = () => {
    router.push('/client-portal/tickets');
  };

  if (!ticketData || (!ticketData.ticket_id && !ticketId)) {
    return (
      <div id="ticket-invalid-data" className="p-4 bg-destructive/10 border border-destructive/30 rounded-lg">
        <p className="text-destructive">{t('invalidTicketData', 'Invalid ticket data')}</p>
      </div>
    );
  }

  return (
    <div className="w-full">
      <BackNav id="back-to-tickets-button" onBack={handleClose} backTo="tickets" className="mb-2" />

      <TicketDetails
        ticketId={ticketData.ticket_id ?? ticketId}
        isOpen={true}
        onClose={handleClose}
        asStandalone={true}
        initialTicket={ticketData}
        initialDocuments={ticketData.documents || []}
        initialStatusOptions={statuses}
        productCode={productCode}
      />
    </div>
  );
}

