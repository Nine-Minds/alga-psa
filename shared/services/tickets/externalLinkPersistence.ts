import type { Knex } from 'knex';
import { TICKET_LINK_ENTITY_TYPES, type IExternalEntityLink, type TicketLinkEntityType } from '@alga-psa/types';
import type { ExternalLinkChange } from '../../lib/externalLinks/externalLinkWorkflowEventPayloads';
import { persistExternalLinksForOwner, publishExternalLinkChange } from '../externalLinks/externalLinkLifecycle';
import {
  normalizeLinkEntityType,
  prepareExternalLinkFor,
  type ExternalLinkFields,
  type LinkOwnerTarget,
  type PreparedExternalLink,
} from '../externalLinks/externalLinkPersistence';
import type { CreateTicketActor } from './createTicketWithSideEffects';

/**
 * External links on tickets and their comments. The rules live in
 * `../externalLinks/externalLinkPersistence.ts`, which serves every kind of owner; this layer keeps the
 * ticket-shaped input its callers use.
 *
 * Lives in `shared/` (not `packages/tickets`) because `applyCreatedFromTemplateEffects` writes links
 * and shared must not import `@alga-psa/tickets`; `packages/tickets` re-exports this module.
 */

export * from '../externalLinks/externalLinkPersistence';

export interface AddExternalLinkInput extends ExternalLinkFields {
  ticket_id: string;
  entity_type?: TicketLinkEntityType;
  /** Required when entity_type === 'comment'. */
  comment_id?: string | null;
}

function ticketLinkTarget(input: AddExternalLinkInput): LinkOwnerTarget {
  const { ticket_id, comment_id } = input;
  return normalizeLinkEntityType(input.entity_type, TICKET_LINK_ENTITY_TYPES) === 'comment'
    ? { entity_type: 'comment', ticket_id, comment_id }
    : { entity_type: 'ticket', ticket_id };
}

export async function prepareExternalLink(
  conn: Knex | Knex.Transaction,
  tenant: string,
  input: AddExternalLinkInput,
): Promise<PreparedExternalLink> {
  return prepareExternalLinkFor(conn, tenant, ticketLinkTarget(input), input);
}

export async function publishExternalLinkEvent(
  eventType: `TICKET_EXTERNAL_LINK_${ExternalLinkChange}`,
  tenant: string,
  row: IExternalEntityLink,
  userId: string | null,
): Promise<void> {
  const change = eventType.slice('TICKET_EXTERNAL_LINK_'.length) as ExternalLinkChange;
  await publishExternalLinkChange(change, tenant, row, userId ? { type: 'user', userId } : { type: 'system' });
}

/** Create the inline links of a ticket or comment create; see `persistExternalLinksForOwner`. */
export async function persistExternalLinksForCreate(
  trx: Knex.Transaction,
  tenant: string,
  ticketId: string,
  links: Array<Omit<AddExternalLinkInput, 'ticket_id'>> | null | undefined,
  actor: CreateTicketActor,
): Promise<IExternalEntityLink[]> {
  return persistExternalLinksForOwner(
    trx,
    tenant,
    (links ?? []).map((link) => ({ target: ticketLinkTarget({ ...link, ticket_id: ticketId }), fields: link })),
    actor,
  );
}
