'use client';

import React, { useMemo } from 'react';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import {
  ExternalLinksSection,
  type ExternalLinksCopy,
  type ExternalLinksDataSource,
} from '@alga-psa/ui/components/externalLinks';
import type { ITicketExternalLinkView } from '../../actions/externalLinks/externalLinkActions';
import { useTicketDataSource, useTicketScreenReadOnly } from './TicketDataSourceContext';

/**
 * The external links of a ticket: the shared section with the ticket's actions and wording.
 * See docs/plans/2026-09-13-ticket-external-system-link-plan.md §5.
 */

interface TicketExternalLinksSectionProps {
  id?: string;
  ticketId: string;
  initialLinks?: ITicketExternalLinkView[];
  onLinksChanged?: (links: ITicketExternalLinkView[]) => void;
  disabled?: boolean;
}

const TicketExternalLinksSection: React.FC<TicketExternalLinksSectionProps> = ({
  id = 'ticket-external-links-section',
  ticketId,
  initialLinks,
  onLinksChanged,
  disabled = false,
}) => {
  const { t } = useTranslation('features/tickets');
  // A read-only ticket screen (for example an ended workspace) shows the section without edits.
  const screenReadOnly = useTicketScreenReadOnly();
  const { externalLinks } = useTicketDataSource();

  const dataSource = useMemo<ExternalLinksDataSource<ITicketExternalLinkView>>(() => ({
    list: () => externalLinks.getTicketExternalLinks(ticketId),
    add: (link) => externalLinks.addExternalLink({ ...link, ticket_id: ticketId, entity_type: 'ticket' }),
    update: (linkId, patch) => externalLinks.updateExternalLink(linkId, patch),
    remove: (linkId) => externalLinks.removeExternalLink(linkId),
    listSystems: () => externalLinks.listExternalSystems(),
  }), [externalLinks, ticketId]);

  const copy: ExternalLinksCopy = {
    relationshipDescription: {
      origin: t('externalLinks.relationshipDescription.origin', 'Where this ticket started. Each ticket can have one origin link, which sets its origin badge.'),
      mirror: t('externalLinks.relationshipDescription.mirror', 'Another record tracking the same work as this ticket.'),
      reference: t('externalLinks.relationshipDescription.reference', 'Supporting information for this ticket.'),
    },
    originExistsHint: t('externalLinks.fields.originExistsHint', 'This ticket already has an origin link.'),
    removeMessage: t('externalLinks.removeDialog.message', 'Remove this external link from the ticket?'),
    visibilityHelp: t('externalLinks.visibility.help', 'Customers with access to this ticket can see this link. Sharing the link does not grant access to the external system.'),
  };

  return (
    <ExternalLinksSection
      id={id}
      entityType="ticket"
      entityId={ticketId}
      dataSource={dataSource}
      copy={copy}
      initialLinks={initialLinks}
      onLinksChanged={onLinksChanged}
      disabled={disabled || screenReadOnly}
      allowPortalVisibility
    />
  );
};

export { TicketExternalLinksSection };
export type { TicketExternalLinksSectionProps };
export default TicketExternalLinksSection;
