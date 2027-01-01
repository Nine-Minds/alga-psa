import { randomUUID } from 'node:crypto';
import { v5 as uuidv5 } from 'uuid';
import { historicalTimestamp } from '@alga-psa/shared/lib/tickets/historicalTimestamp';
import { HISTORICAL_TICKET_ERROR_PREFIX, validateHistoricalDates } from '@alga-psa/shared/lib/tickets/historicalTicket';
import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { PSA_IMPORT_EXTERNAL_SYSTEM_KEY } from '@alga-psa/types';
import {
  ExternalLinkValidationError,
  assertNoLinkConflict,
} from '@alga-psa/shared/services/tickets/externalLinkPersistence';
import { SharedNumberingService } from '@alga-psa/shared/services/numberingService';
import { importNote } from './seededRowMatching';
import type { ApplierContext } from './context';

/**
 * What an AMP import carries over besides the record's own fields: the source
 * creation/closure dates, who wrote a comment, and the number the source
 * system showed a human. Each one is best-effort — a record whose history
 * cannot be carried is still imported, with a warning on its outcome, because
 * losing the ticket is worse than losing its date.
 */

/** A source timestamp as an ISO instant, or null when it is unusable. */
export function carriedTimestamp(value: unknown): string | null {
  if (typeof value !== 'string' || value.trim().length === 0) return null;
  return historicalTimestamp(value);
}

/**
 * The source's own opening (and closure) instants for a ticket, or null when
 * the package carries none or they break the historical invariants the ticket
 * model enforces. The quiet core applier writes the columns itself, so it has
 * to check what `TicketModel.createTicket` would have checked for it.
 */
export function carriedTicketDates(
  row: { created_at?: unknown; closed_at?: unknown },
  now: Date = new Date(),
): { entered_at: string; closed_at: string | null } | null {
  const enteredAt = carriedTimestamp(row.created_at);
  if (!enteredAt) return null;
  const carriedClosed = typeof row.closed_at === 'string' && row.closed_at.trim().length > 0;
  const closedAt = carriedClosed ? carriedTimestamp(row.closed_at) : null;
  if (carriedClosed && !closedAt) return null;
  try {
    validateHistoricalDates({ entered_at: enteredAt, closed_at: closedAt }, now);
  } catch (error) {
    if (error instanceof Error && error.message.startsWith(HISTORICAL_TICKET_ERROR_PREFIX)) return null;
    throw error;
  }
  return { entered_at: enteredAt, closed_at: closedAt };
}

/** Trimmed source number, or null when the record carries none. */
export function carriedSourceNumber(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * Record the source system's own ticket number as an `origin` external link,
 * in the applier's transaction. Outside a whole-tenant transfer it is the only
 * place for that number, because Alga's `ticket_number` is its own: it is rendered by the ticket's origin badge and
 * external-links section and indexed for search.
 *
 * A uniqueness conflict (the same source number already claimed by another
 * ticket) is a warning, never a ticket failure.
 */
export async function recordSourceTicketNumber(
  trx: Knex.Transaction,
  context: ApplierContext,
  ticketId: string,
  sourceNumber: string,
  sourceNamespace: string,
): Promise<string[]> {
  const candidate = {
    // Source numbers are customer-facing; other private links stay private.
    portal_visible: true,
    entity_type: 'ticket' as const,
    entity_id: ticketId,
    ticket_id: ticketId,
    system: PSA_IMPORT_EXTERNAL_SYSTEM_KEY,
    external_id: sourceNumber,
    // The ledger namespace identifies the source account independently of a run.
    // Realm alone is not part of external-link uniqueness.
    external_parent_id: JSON.stringify([context.sourceSystem ?? null, sourceNamespace]),
    realm: context.sourceSystem ?? null,
    url: null,
    title: null,
    relationship: 'origin' as const,
  };
  try {
    await assertNoLinkConflict(trx, context.tenant, candidate);
  } catch (error) {
    if (error instanceof ExternalLinkValidationError) {
      return [
        'SOURCE_NUMBER_CONFLICT',
      ];
    }
    throw error;
  }

  // The pre-check is advisory: another writer can claim the identity before
  // this insert. DO NOTHING handles either unique index without aborting the
  // ticket transaction, so the ledger can still record the warning.
  const inserted = await tenantDb(trx, context.tenant).table('external_entity_links').insert({
    tenant: context.tenant,
    ...candidate,
    actor: null,
    external_status: null,
    external_updated_at: null,
    metadata: null,
    created_by: context.actorUserId,
  }).onConflict().ignore().returning('link_id');
  return inserted.length ? [] : ['SOURCE_NUMBER_CONFLICT'];
}

/** The warning that names a restored ticket whose own number was in use here. */
export const TICKET_RENUMBERED = 'TICKET_RENUMBERED';

/**
 * The number of a ticket in a whole-tenant transfer. The ticket is the same one, so it keeps
 * the number customers quote. Only when a ticket here has that number already does it get the
 * next free one, never a number another packaged ticket still needs.
 */
export function restoredTicketNumber(trx: Knex.Transaction, context: ApplierContext, sourceNumber: string | null)
  : Promise<{ number: string; warnings: string[] }> {
  return restoredNumber(trx, context, sourceNumber, { entity: 'tickets', field: 'source_ticket_number', table: 'tickets', column: 'ticket_number', sequence: 'TICKET', note: TICKET_RENUMBERED });
}

async function restoredNumber(trx: Knex.Transaction, context: ApplierContext, sourceNumber: string | null, kind: {
  entity: 'tickets' | 'projects'; field: string; table: string; column: string; sequence: 'TICKET' | 'PROJECT'; note: typeof TICKET_RENUMBERED | typeof PROJECT_RENUMBERED;
}): Promise<{ number: string; warnings: string[] }> {
  const own = tenantDb(trx, context.tenant);
  const taken = async (number: string) => Boolean(await own.table(kind.table).where({ [kind.column]: number }).first(kind.column));
  if (sourceNumber && !await taken(sourceNumber)) return { number: sourceNumber, warnings: [] };
  const packaged = async (number: string) => Boolean(await own.table('migration_staged_records')
    .where({ migration_job_id: context.migrationJobId, entity_type: kind.entity })
    .whereRaw('payload->>? = ?', [kind.field, number]).first('package_record_id'));
  let number: string;
  do number = await SharedNumberingService.getNextNumber(kind.sequence, { knex: trx, tenant: context.tenant });
  while (await taken(number) || await packaged(number));
  return { number, warnings: sourceNumber ? [importNote(kind.note, `${sourceNumber} → ${number}`)] : [] };
}

/** The warning that names a restored project whose own number was in use here. */
export const PROJECT_RENUMBERED = 'PROJECT_RENUMBERED';

/** The same for a project. */
export function restoredProjectNumber(trx: Knex.Transaction, context: ApplierContext, sourceNumber: string | null): Promise<{ number: string; warnings: string[] }> {
  return restoredNumber(trx, context, sourceNumber, { entity: 'projects', field: 'number', table: 'projects', column: 'project_number', sequence: 'PROJECT', note: PROJECT_RENUMBERED });
}

export interface CarriedCommentAuthor {
  actor_reference_id: string;
  actor_display_name: string;
  actor_organization_name: string;
}

/**
 * The organization shown beside an imported author's name when the package
 * carries none. It says where the name came from, which is the only thing the
 * import actually knows: the source system's own product name, which reads the
 * same in every locale. The manifest's machine slug (`nable-msp-manager`) is
 * not for a human to read, and the import never invents an employer, so a
 * source with no product name of its own — a spreadsheet, a third-party
 * exporter — gets the neutral label instead of its slug.
 */
const SOURCE_SYSTEM_LABELS: Record<string, string> = {
  'nable-msp-manager': 'N-able MSP Manager',
  'connectwise-psa': 'ConnectWise PSA',
  halopsa: 'HaloPSA',
};

const IMPORTED_HISTORY_LABEL = 'Imported history';

export function importedAuthorOrganization(
  authorOrganization: string | null | undefined,
  sourceSystem: string | null | undefined,
): string {
  const carried = (authorOrganization ?? '').trim();
  if (carried) return carried;
  return SOURCE_SYSTEM_LABELS[(sourceSystem ?? '').trim().toLowerCase()] ?? IMPORTED_HISTORY_LABEL;
}

/**
 * Attribution for a comment whose author matched no tenant contact but whose
 * source name travelled with the package. One
 * `collaboration_actor_references` row per distinct (name, organization) pair,
 * reused within the migration job for every comment that pair wrote — the same retained-identity
 * mechanism the workspace importer uses for historical people, and the same
 * one `resolveCommentAuthor` renders as "Name (Organization)".
 *
 * No Alga user is ever created or guessed: `actor_tenant`/`actor_user_id` are
 * synthetic uuids that name nothing, and the CHECK on `comments` keeps
 * `user_id`/`contact_id` NULL for these rows.
 */
export async function carriedCommentAuthor(
  trx: Knex.Transaction,
  context: ApplierContext,
  authorName: string,
  authorOrganization: string | null,
): Promise<CarriedCommentAuthor> {
  const displayName = authorName.trim();
  const organizationName = importedAuthorOrganization(authorOrganization, context.sourceSystem);

  // Dedicated, deterministic namespace: never reuse an authenticated collaborator
  // just because their display name matches. DB lookup also survives retries and
  // transaction rollbacks without retaining an uncommitted reference in memory.
  const actorTenant = uuidv5(JSON.stringify(['amp-history', context.tenant, context.migrationJobId]), uuidv5.URL);
  const actorUserId = uuidv5(JSON.stringify([displayName, organizationName]), actorTenant);
  const db = tenantDb(trx, context.tenant);
  const existing = await db
    .table('collaboration_actor_references')
    .where({ actor_tenant: actorTenant, actor_user_id: actorUserId })
    .first<{ actor_reference_id: string }>('actor_reference_id');
  if (existing) {
    return {
      actor_reference_id: existing.actor_reference_id,
      actor_display_name: displayName,
      actor_organization_name: organizationName,
    };
  }

  const actorReferenceId = randomUUID();
  await db.table('collaboration_actor_references').insert({
    tenant: context.tenant,
    actor_reference_id: actorReferenceId,
    // Qualified historical identity, not a foreign tenant or user: the table's
    // CHECK only requires it to differ from the owning tenant.
    actor_tenant: actorTenant,
    actor_user_id: actorUserId,
    display_name: displayName,
    organization_name: organizationName,
  });
  return {
    actor_reference_id: actorReferenceId,
    actor_display_name: displayName,
    actor_organization_name: organizationName,
  };
}
