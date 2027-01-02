/**
 * Who may write a tag, decided by the kernel and not by a role name.
 *
 * Three questions, each neutral (answered "allowed" before any rule is read) for everyone a built-in rule resolver
 * does not govern, so ordinary MSP tagging is unchanged:
 *
 *  - may the caller write THE RECORD being tagged (`assertTagTargetWritable`): a seat technician works a ticket on
 *    an in-scope board or a task of a shared project, and RBAC alone (`ticket:update`, `project_task:update`) does
 *    not say which;
 *  - may the caller use THIS tag (`isTagDefinitionVisible`): the tag read scope, the same one the picker's list is
 *    narrowed by, applied to the definition the server is about to map;
 *  - may the caller manage tag DEFINITIONS (`isTagDefinitionManagementRestricted`): the resolver's closed baseline
 *    grants a seat `tag:read` only, so renaming, recoloring and deleting a definition is closed to it whatever its
 *    role holds, exactly as creating one is (`tagCreationRestriction`).
 *
 * Applying or removing a MAPPING is a write on the record, not on the definition: that is why the first question
 * is the record's and the third is not asked for it.
 */
import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import type { IUserWithRoles, TaggedEntityType } from '@alga-psa/types';
import {
  assertWorkItemParentAllowed,
  isParentResourceDeniedError,
  isResolverGovernedActionAllowed,
  isResolverGovernedUser,
} from '@alga-psa/authorization/recordCreateAuthorization';
import { authorizeTicketRecordAccess } from '@alga-psa/authorization/ticketRecordAuthorization';
import { assertClientTagsWritable } from './clientTagAuthorization';
import { resolveTagReadScope } from './tagReadScope';

export const TAG_DEFINITION_MANAGEMENT_RESTRICTED_MESSAGE = 'Permission denied: Tag definitions are managed by the MSP';

/** Whether a resolver's closed baseline bars the caller from `action` (update / delete) on tag definitions. */
export async function isTagDefinitionManagementRestricted(
  db: Knex | Knex.Transaction,
  input: { tenant: string; user: IUserWithRoles },
  action: 'update' | 'delete',
): Promise<boolean> {
  return !await isResolverGovernedActionAllowed(db, { ...input, resourceType: 'tag', action });
}

export async function assertTagDefinitionManagementAllowed(
  db: Knex | Knex.Transaction,
  input: { tenant: string; user: IUserWithRoles },
  action: 'update' | 'delete',
): Promise<void> {
  if (await isTagDefinitionManagementRestricted(db, input, action)) {
    throw new Error(TAG_DEFINITION_MANAGEMENT_RESTRICTED_MESSAGE);
  }
}

function isRecordDenial(error: unknown): boolean {
  if (isParentResourceDeniedError(error)) return true;
  return error instanceof Error && (error.message.startsWith('Permission denied') || error.message === 'Ticket not found');
}

/**
 * For a caller a resolver governs (a seat technician): resolves `true` when it may write the record a tag is mapped
 * to and throws `Permission denied` when it may not. Resolves `false` for everyone else, whose RBAC decision stands.
 * A ticket is decided by its own record authorization; a project task by the parent project it is governed through
 * (a seat technician's shared projects). Any other kind has no record path a governed caller is granted: refused.
 */
export async function assertTagTargetWritable(
  trx: Knex.Transaction,
  tenant: string,
  user: IUserWithRoles,
  taggedType: TaggedEntityType,
  taggedId: string,
): Promise<boolean> {
  if (!await isResolverGovernedUser(trx, { tenant, user })) {
    if (taggedType === 'client') await assertClientTagsWritable(trx, tenant, user, taggedId);
    return false;
  }
  try {
    if (taggedType === 'ticket') {
      await authorizeTicketRecordAccess({ trx, tenant, user, ticketId: taggedId, action: 'update' });
      return true;
    }
    if (taggedType === 'project_task') {
      await assertWorkItemParentAllowed(trx, {
        tenant, user, resolver: 'tagged_entity', discriminator: taggedType, id: taggedId,
      }, 'tags');
      return true;
    }
  } catch (error) {
    if (!isRecordDenial(error)) throw error;
  }
  throw new Error(`Permission denied: You don't have permission to update this ${taggedType.replace('_', ' ')}`);
}

/**
 * Whether a resolver governs the caller (a seat technician). The one server-side signal the tag UI keys its
 * existing-only behaviour on; an ordinary MSP user is never governed, whatever `tag:create` it lacks.
 */
export async function isTagWriteGoverned(
  db: Knex | Knex.Transaction,
  input: { tenant: string; user: IUserWithRoles },
): Promise<boolean> {
  return isResolverGovernedUser(db, input);
}

/**
 * Narrow a query over `tag_definitions` (aliased `alias`) to the definitions a governed caller may choose from:
 * one with a mapping on a record in scope (the tag read scope) or, when `includeUnmapped` (a resolver-governed seat
 * only: any other narrowed caller keeps the plain scope), one with no mapping at all. A seat that removes
 * a definition's last use must still be able to re-apply it (it cannot recreate it), so a definition nothing is
 * mapped to stays a choice. A definition mapped only outside the seat's scope is not.
 */
export function applyUsableDefinitionScope(
  trx: Knex.Transaction,
  tenant: string,
  scope: NonNullable<Awaited<ReturnType<typeof resolveTagReadScope>>>,
  query: Knex.QueryBuilder,
  alias: string,
  includeUnmapped: boolean,
): void {
  if (!includeUnmapped) {
    scope.applyToDefinitions(query, alias);
    return;
  }
  const scopedDb = tenantDb(trx, tenant);
  const anyMapping = scopedDb.table('tag_mappings as any_tm')
    .select(trx.raw('1'))
    .whereRaw('?? = ??', ['any_tm.tag_id', `${alias}.tag_id`]);
  scopedDb.tenantWhereColumn(anyMapping, 'any_tm.tenant', `${alias}.tenant`);
  query.where((group: Knex.QueryBuilder) => {
    group.where((inScope: Knex.QueryBuilder) => scope.applyToDefinitions(inScope, alias))
      .orWhereNotExists(anyMapping);
  });
}

/** Tagged kinds whose own table names their client, with its id and client columns. */
const CLIENT_OWNED_RECORDS: Partial<Record<TaggedEntityType, { table: string; id: string; client: string }>> = {
  client: { table: 'clients', id: 'client_id', client: 'client_id' },
  contact: { table: 'contacts', id: 'contact_name_id', client: 'client_id' },
};
const MAPPING_PAGE = 1000;

/**
 * Whether a client or contact tag is on a record in scope. Asked in two steps, because Citus keeps the tag
 * tables on the coordinator and distributes clients and contacts, and refuses a query that joins the two.
 */
async function isMappedInScope(
  trx: Knex.Transaction,
  tenant: string,
  scope: NonNullable<Awaited<ReturnType<typeof resolveTagReadScope>>>,
  definitionId: string,
  taggedType: TaggedEntityType,
  record: { table: string; id: string; client: string },
): Promise<{ mapped: boolean; inScope: boolean }> {
  let after: string | undefined;
  for (;;) {
    const page = tenantDb(trx, tenant).table('tag_mappings')
      .where({ tag_id: definitionId, tagged_type: taggedType }).orderBy('mapping_id').limit(MAPPING_PAGE);
    if (after) page.where('mapping_id', '>', after);
    const mappings: Array<{ mapping_id: string; tagged_id: string }> = await page.select('mapping_id', 'tagged_id');
    if (mappings.length === 0) return { mapped: after !== undefined, inScope: false };
    const records = tenantDb(trx, tenant).table(`${record.table} as r`).whereIn(`r.${record.id}`, mappings.map((mapping) => mapping.tagged_id));
    scope.applyToRecords(records, `r.${record.client}`);
    if (await records.first(`r.${record.id}`)) return { mapped: true, inScope: true };
    after = mappings[mappings.length - 1].mapping_id;
  }
}

/**
 * Whether the caller may use the tag definition: always, unless the caller's read scope is narrowed (a seat
 * technician), in which case only a definition one of whose mappings is on a record in scope, or that no record
 * uses at all (see `applyUsableDefinitionScope`).
 */
export async function isTagDefinitionVisible(
  trx: Knex.Transaction,
  tenant: string,
  user: IUserWithRoles,
  definitionId: string,
  taggedType?: TaggedEntityType,
): Promise<boolean> {
  const scope = await resolveTagReadScope(trx, tenant, user);
  if (!scope) return true;
  const record = taggedType && CLIENT_OWNED_RECORDS[taggedType];
  if (record) {
    const { mapped, inScope } = await isMappedInScope(trx, tenant, scope, definitionId, taggedType, record);
    return inScope || (!mapped && await isTagWriteGoverned(trx, { tenant, user }));
  }
  const query = tenantDb(trx, tenant).table('tag_definitions as td').where('td.tag_id', definitionId);
  applyUsableDefinitionScope(trx, tenant, scope, query, 'td', await isTagWriteGoverned(trx, { tenant, user }));
  return Boolean(await query.first('td.tag_id'));
}

/**
 * Whether the caller may use the text as a tag of this type: every definition sharing the text must be visible
 * (see `isTagDefinitionVisible`). One it cannot see could be the definition that gets reused, or collide with a
 * create, so a visible twin does not make the text usable. True when no definition has the text.
 */
export async function isTagTextUsable(
  trx: Knex.Transaction,
  tenant: string,
  user: IUserWithRoles,
  tagText: string,
  taggedType: TaggedEntityType,
): Promise<boolean> {
  const scope = await resolveTagReadScope(trx, tenant, user);
  if (!scope) return true;
  const sameText = await tenantDb(trx, tenant).table('tag_definitions as td')
    .where({ 'td.tag_text': tagText.trim(), 'td.tagged_type': taggedType })
    .select('td.tag_id');
  for (const row of sameText) {
    if (!await isTagDefinitionVisible(trx, tenant, user, row.tag_id, taggedType)) return false;
  }
  return true;
}
