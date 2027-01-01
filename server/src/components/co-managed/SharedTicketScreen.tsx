'use client';

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import TicketDetailsContainer from '@alga-psa/tickets/components/ticket/TicketDetailsContainer';
import { TicketDataSourceProvider } from '@alga-psa/tickets/components/ticket/TicketDataSourceContext';
import { composeTicketDataSource } from '@alga-psa/tickets/lib/ticketDataSource';
import type { CoManagedSharedResource, CoManagedSharedWorkSummary } from '@alga-psa/co-managed';
import BackNav from '@alga-psa/ui/components/BackNav';
import { Button } from '@alga-psa/ui/components/Button';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { checkSharedTicketClosureAction, saveSharedTicketEditAction } from '@/lib/actions/coManagedTicketEditActions';
import { createCoManagedSharedTicketDataSource } from '@/lib/co-managed/sharedTicketDataSource';
import { conversationAuthorMaps } from '@/lib/co-managed/sharedConversationMapping';
import type { SharedTicketDetailsResult } from '@/lib/co-managed/sharedTicketDataTypes';
import CoManagedTicketSection from './CoManagedTicketSection';
import { newCoManagedOperationId } from './coManagedOperationId';
import { createSharedConversationSession } from './sharedConversationSession';

/** The summary shape the data source is bound to, rebuilt from the already admitted details (no second read). */
function summaryFromDetails(details: SharedTicketDetailsResult): CoManagedSharedWorkSummary {
  const { ticket, options } = details.ticketData;
  const named = (id: string | undefined, list: Array<{ value: string; label: string }>) =>
    id ? { id, name: list.find(option => option.value === id)?.label ?? null } : undefined;
  const fields: Record<string, unknown> = {};
  for (const key of ['ticket_number', 'title', 'is_closed', 'entered_at', 'updated_at', 'closed_at'] as const) {
    if (key in ticket) fields[key] = ticket[key];
  }
  const board = named(ticket.board_id, options.board), status = named(ticket.status_id, options.status), priority = named(ticket.priority_id, options.priority);
  if (board) fields.board = board;
  if (status) fields.status = { ...status, name: ticket.status_name ?? status.name };
  if (priority) fields.priority = { ...priority, name: ticket.priority_name ?? priority.name };
  return { resource: details.resource, revision: details.screen.revision, fields } as unknown as CoManagedSharedWorkSummary;
}

/**
 * The native ticket screen (Grid and Entry) for a ticket shared with this MSP, composed through
 * the L3a ticket data-source seam. Nothing in `TicketDetails` is forked or branched: the shared
 * data source supplies the record, the conversation and the allowed field edits, everything it
 * does not back is absent or refuses (a foreign ticket id never reaches a native action), and the
 * co-managed section arrives through the `appSection` slot.
 */
// LEVERAGE: pattern shared-ticket-screen-composition — CoManagedSharedTicket (customer-tickets route) and this screen both mount TicketDetailsContainer over the shared data source; one should delegate to the other once the old route is a redirect.
export default function SharedTicketScreen({ resource, initialDetails, backHref }: {
  resource: CoManagedSharedResource; initialDetails: SharedTicketDetailsResult | null; backHref: string;
}) {
  const { t } = useTranslation('features/tickets');
  const tRef = useRef(t);
  tRef.current = t;
  const { t: tLicensing } = useTranslation('msp/licensing');
  const tLicensingRef = useRef(tLicensing);
  tLicensingRef.current = tLicensing;
  const session = useMemo(() => createSharedConversationSession(resource, { t: (key, fallback) => tRef.current(key, { defaultValue: fallback }) }), [resource]);
  const conversation = useSyncExternalStore(session.subscribe, session.snapshot, session.snapshot);
  const [state, setState] = useState<'loading' | 'ready' | 'failed'>('loading');
  const load = useCallback(() => {
    setState('loading');
    session.load().then(() => setState('ready'), () => setState('failed'));
  }, [session]);
  useEffect(() => { if (initialDetails) load(); }, [initialDetails, load]);

  const dataSource = useMemo(() => {
    if (!initialDetails) return null;
    const base = createCoManagedSharedTicketDataSource(summaryFromDetails(initialDetails), backHref, {
      conversation: state === 'ready' ? session : undefined,
      edit: initialDetails.editor.editableFields.length ? {
        editableFields: initialDetails.editor.editableFields,
        baselines: { ...initialDetails.editor.baselines },
        checkClosure: (statusId, pending) => checkSharedTicketClosureAction(resource, statusId, pending),
        save: request => saveSharedTicketEditAction(resource, request),
        newOperationId: newCoManagedOperationId,
        sharingRefusalMessage: () => tLicensingRef.current('coManaged.ticket.sharingRefused', {
          defaultValue: "Your changes weren't saved because of this workspace's sharing settings." }),
      } : undefined,
    });
    return composeTicketDataSource(base, {
      slots: {
        appSection: ({ layout, refresh }) => <CoManagedTicketSection target={{ kind: 'shared', resource }} layout={layout} onChanged={refresh} />,
      },
    });
  }, [initialDetails, backHref, session, state, resource]);

  const ticketData = useMemo(() => {
    if (!initialDetails) return null;
    const maps = conversation ? conversationAuthorMaps(conversation.items, conversation.actor) : { userMap: {}, contactMap: {} };
    return { ...initialDetails.ticketData, comments: session.comments(), userMap: maps.userMap, contactMap: maps.contactMap };
  }, [initialDetails, session, state, conversation]);

  if (!initialDetails || !dataSource || !ticketData) {
    return <div id="co-managed-shared-ticket-unavailable" role="alert" className="flex items-center gap-block text-sm">
      <BackNav id="co-managed-shared-ticket-back" href={backHref} backTo="customerTickets" />
      <p>{t('conversation.shared.unavailable', 'This ticket is not available.')}</p>
    </div>;
  }
  if (state === 'loading') {
    return <p id="co-managed-shared-ticket-loading" role="status" className="text-sm text-[rgb(var(--color-text-600))]">
      {t('conversation.shared.loading', 'Loading the shared conversation...')}
    </p>;
  }
  return <div id="co-managed-shared-ticket" className="bg-[rgb(var(--color-app-ground))]">
    {state === 'failed' && (
      <div id="co-managed-shared-ticket-conversation-error" role="alert" className="flex items-center gap-toolbar p-card text-sm">
        <span>{t('conversation.shared.loadError', 'The shared conversation could not be loaded.')}</span>
        <Button id="co-managed-shared-ticket-reload" variant="outline" size="sm" onClick={load}>{t('conversation.shared.reload', 'Reload')}</Button>
      </div>
    )}
    {initialDetails.editor.sharingRestricted && (
      <p id="co-managed-shared-ticket-sharing-note" role="note" className="pb-head text-sm text-[rgb(var(--color-text-600))]">
        {tLicensing('coManaged.ticket.sharingLocked', { defaultValue: "Some fields can't be changed because of this workspace's sharing settings." })}
      </p>
    )}
    <TicketDataSourceProvider dataSource={dataSource}>
      <TicketDetailsContainer ticketData={ticketData as never} hideSlaStatus hideBilling hideScheduling hideTimeEntry hideMaterials disableAgentSchedule />
    </TicketDataSourceProvider>
  </div>;
}
