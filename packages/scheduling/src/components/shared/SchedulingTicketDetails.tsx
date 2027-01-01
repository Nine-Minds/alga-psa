'use client';

import React from 'react';
import { useFormatters, useTranslation } from '@alga-psa/ui/lib/i18n/client';
import type { SchedulingTicketDetailsRecord } from '../../actions/ticketLookupActions';
import { DrawerHeader } from '@alga-psa/ui/components/Drawer';

interface SchedulingTicketDetailsProps {
  ticket: SchedulingTicketDetailsRecord;
}

export function SchedulingTicketDetails({
  ticket,
}: SchedulingTicketDetailsProps): React.JSX.Element {
  const { t } = useTranslation('msp/schedule');
  const { formatDate } = useFormatters();

  function formatDateTime(value: Date | string | null | undefined): string {
    if (!value) return t('ticketDetails.notAvailable');
    const date = value instanceof Date ? value : new Date(value);
    return Number.isNaN(date.getTime()) ? String(value) : formatDate(date, {
      year: 'numeric', month: 'numeric', day: 'numeric',
      hour: 'numeric', minute: 'numeric', second: 'numeric',
    });
  }

  return (
    <div className="h-full">
      <div className="flex flex-col gap-block">
        <DrawerHeader
          title={ticket.ticket_number ? t('ticketDetails.numberedTitle', { number: ticket.ticket_number }) : t('ticketDetails.title')}
        />

        <div>
          <span className="text-sm font-bold">{t('ticketDetails.fields.title.label')}</span>
          <span className="text-sm block mt-label">{ticket.title || t('ticketDetails.untitled')}</span>
        </div>

        <div>
          <span className="text-sm font-bold">{t('ticketDetails.fields.description.label')}</span>
          <span className="text-sm block mt-label whitespace-pre-wrap">
            {ticket.description || t('ticketDetails.noDescription')}
          </span>
        </div>

        <div>
          <span className="text-sm font-bold">{t('ticketDetails.fields.status.label')}</span>
          <span className="text-sm block mt-label">{ticket.status || t('ticketDetails.notAvailable')}</span>
        </div>

        <div>
          <span className="text-sm font-bold">{t('ticketDetails.fields.priority.label')}</span>
          <span className="text-sm block mt-label">{ticket.priority || t('ticketDetails.notAvailable')}</span>
        </div>

        <div>
          <span className="text-sm font-bold">{t('ticketDetails.fields.board.label')}</span>
          <span className="text-sm block mt-label">{ticket.board_name || t('ticketDetails.notAvailable')}</span>
        </div>

        <div>
          <span className="text-sm font-bold">{t('ticketDetails.fields.client.label')}</span>
          <span className="text-sm block mt-label">{ticket.client_name || t('ticketDetails.notAvailable')}</span>
        </div>

        <div>
          <span className="text-sm font-bold">{t('ticketDetails.fields.contact.label')}</span>
          <span className="text-sm block mt-label">{ticket.contact_name || t('ticketDetails.notAvailable')}</span>
        </div>

        <div>
          <span className="text-sm font-bold">{t('ticketDetails.fields.assignedUser.label')}</span>
          <span className="text-sm block mt-label">{ticket.assigned_user_name || t('ticketDetails.unassigned')}</span>
        </div>

        <div>
          <span className="text-sm font-bold">{t('ticketDetails.fields.entered.label')}</span>
          <span className="text-sm block mt-label">{formatDateTime(ticket.entered_at)}</span>
        </div>

        <div>
          <span className="text-sm font-bold">{t('ticketDetails.fields.updated.label')}</span>
          <span className="text-sm block mt-label">{formatDateTime(ticket.updated_at)}</span>
        </div>

        <div>
          <span className="text-sm font-bold">{t('ticketDetails.fields.closed.label')}</span>
          <span className="text-sm block mt-label">{formatDateTime(ticket.closed_at)}</span>
        </div>
      </div>
    </div>
  );
}
