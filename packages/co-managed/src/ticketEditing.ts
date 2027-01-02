import { createHash } from 'node:crypto';
import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { assertCoManagedOperationalWrite, isCoManagedLifecycleError } from '@alga-psa/licensing/lifecycle';
import { applyPriorityKindFilter, boardFieldKind, findBoardFieldProblems, loadBoard, translateStandardCategoryForBoard } from '@alga-psa/shared/lib/tickets/boardFieldRules';
import { withCoManagedSharedWork, type CoManagedSharedResource, type CoManagedSharedWorkContext } from './sharedWork';
import { CoManagedSharedWorkError, isCoManagedUuid, snapshotCoManagedSessionActor, assertCoManagedSessionUnexpired, type CoManagedSessionActor } from './sharedWorkIdentity';
import { CO_MANAGED_TICKET_SUBCATEGORY_ALIASES } from './sharedWorkProjection';
import { isCoManagedReadFieldHidden } from './sharedWorkRedaction';
import { ensureCoManagedActorReference } from './actorReferences';

export interface CoManagedTicketEditValues {
  title: string;
  url: string | null;
  status_id: string;
  priority_id: string | null;
  due_date: string | null;
  response_state: 'awaiting_client' | 'awaiting_internal' | null;
  /** Rich text (BlockNote JSON string) persisted as `tickets.attributes.description`, exactly as the native screen does. */
  description: string | null;
  /** A top-level category of the ticket's board in the customer tenant. */
  category_id: string | null;
}
export type CoManagedTicketEditField = keyof CoManagedTicketEditValues;
export type CoManagedTicketEditPatch = Partial<CoManagedTicketEditValues>;
export interface CoManagedTicketEditRequest { operationId: string; expected: CoManagedTicketEditPatch; patch: CoManagedTicketEditPatch }
export interface CoManagedTicketEditReceipt { operationId: string; appliedAt: string }
export interface CoManagedTicketEditorState {
  resource: CoManagedSharedResource;
  values: CoManagedTicketEditPatch;
  editableFields: CoManagedTicketEditField[];
  /** Set only for a caller who may otherwise edit, when policy locks the classification.
   * Decided by policy alone, never by the ticket's data, and names no field. */
  sharingRestricted?: true;
  selectedOptions: Partial<Record<'status_id' | 'priority_id' | 'category_id', { id: string; name: string }>>;
}
/** The canonical native `updateTicketInTransaction` patch for an admitted edit. */
export interface CoManagedNativeTicketPatch {
  title?: string; url?: string | null; status_id?: string; priority_id?: string | null; due_date?: string | null;
  response_state?: 'awaiting_client' | 'awaiting_internal' | null;
  category_id?: string | null; subcategory_id?: null; attributes?: Record<string, unknown>;
}
export const COMANAGED_TICKET_DESCRIPTION_MAX_LENGTH = 1_000_000;
export interface CoManagedTicketEditContext extends CoManagedSharedWorkContext {
  actorReferenceId: string;
  assertWriteAuthority: (trx: Knex.Transaction) => Promise<void>;
}
export class CoManagedTicketEditError extends Error {
  constructor(public readonly code: 'INVALID_TICKET_EDIT' | 'TICKET_EDIT_CONFLICT' | 'TICKET_EDIT_OPERATION_CONFLICT') {
    super({ INVALID_TICKET_EDIT: 'The shared ticket edit is not valid.',
      TICKET_EDIT_CONFLICT: 'The ticket changed. Reload it before saving.',
      TICKET_EDIT_OPERATION_CONFLICT: 'This operation was already used for a different edit.' }[code]);
    this.name = 'CoManagedTicketEditError';
  }
}
/** A refusal caused by the effective field policy, as opposed to lost access or workflow state.
 * It stays a shared-work forbidden error for every caller that does not tell them apart. */
export class CoManagedSharingRestrictionError extends CoManagedSharedWorkError {}
const fields: CoManagedTicketEditField[] = ['title', 'url', 'status_id', 'priority_id', 'due_date', 'response_state', 'description', 'category_id'];
const fieldSources: Record<CoManagedTicketEditField | 'subcategory_id', readonly string[]> = {
  title: ['title', 'tickets.title'], url: ['url', 'tickets.url'], due_date: ['due_date', 'tickets.due_date'],
  response_state: ['response_state', 'tickets.response_state'],
  status_id: ['status', 'status_id', 'status_name', 'tickets.status_id', 'statuses'],
  priority_id: ['priority', 'priority_id', 'priority_name', 'tickets.priority_id', 'priorities'],
  description: ['description', 'attributes', 'tickets.attributes', 'tickets.description'],
  category_id: ['category', 'category_id', 'category_name', 'tickets.category_id', 'categories'],
  subcategory_id: CO_MANAGED_TICKET_SUBCATEGORY_ALIASES,
};
/** `description` is not a column: it lives inside the native `attributes` document. */
function attributesDescription(attributes: unknown): string | null {
  if (!attributes || typeof attributes !== 'object' || Array.isArray(attributes)) return null;
  const description = (attributes as Record<string, unknown>).description;
  return typeof description === 'string' ? description : null;
}
const fieldValue = (row: any, field: CoManagedTicketEditField): string | null =>
  field === 'description' ? attributesDescription(row.attributes) : normalizeValue(row[field]);
const normalizeValue = (value: unknown): string | null => value == null ? null : value instanceof Date ? value.toISOString() : String(value);
const hidden = (context: CoManagedSharedWorkContext, field: keyof typeof fieldSources) => isCoManagedReadFieldHidden(context.redactedFields, fieldSources[field]);
function ticketResource(input: CoManagedSharedResource): CoManagedSharedResource {
  if (!input || input.kind !== 'ticket' || ![input.tenant, input.relationshipId, input.id].every(isCoManagedUuid)) throw new CoManagedSharedWorkError();
  return { kind: 'ticket', tenant: input.tenant.toLowerCase(), relationshipId: input.relationshipId.toLowerCase(), id: input.id.toLowerCase() };
}
function snapshotRequest(input: CoManagedTicketEditRequest): CoManagedTicketEditRequest {
  const invalid = () => { throw new CoManagedTicketEditError('INVALID_TICKET_EDIT'); };
  if (!input || !isCoManagedUuid(input.operationId) || Object.keys(input).some(key => !['operationId', 'expected', 'patch'].includes(key))) invalid();
  const expected: Record<string, string | null> = {}, patch: Record<string, string | null> = {};
  for (const key of ['expected', 'patch'] as const) {
    const value = input[key];
    if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(field => !fields.includes(field as CoManagedTicketEditField))) invalid();
  }
  const keys = fields.filter(field => Object.prototype.hasOwnProperty.call(input.patch, field));
  if (!keys.length || keys.length !== Object.keys(input.expected).length || keys.some(field => !Object.prototype.hasOwnProperty.call(input.expected, field))) invalid();
  for (const field of keys) {
    const before = input.expected[field], value = input.patch[field];
    if ((before !== null && typeof before !== 'string') || (value !== null && typeof value !== 'string')) invalid();
    if ((typeof value === 'string' && value.includes('\0')) || (typeof before === 'string' && before.includes('\0'))) invalid();
    if (field === 'title' && (typeof value !== 'string' || !value.trim() || value.length > 255)) invalid();
    if (field === 'url' && typeof value === 'string' && value.length > 2048) invalid();
    if (field === 'status_id' && !isCoManagedUuid(value)) invalid();
    if (field === 'priority_id' && value !== null && !isCoManagedUuid(value)) invalid();
    if (field === 'due_date' && value !== null && (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(value) || !Number.isFinite(Date.parse(value)))) invalid();
    if (field === 'description' && (typeof value !== 'string' || value.length > COMANAGED_TICKET_DESCRIPTION_MAX_LENGTH)) invalid();
    if (field === 'category_id' && value !== null && !isCoManagedUuid(value)) invalid();
    if (field === 'response_state' && value !== null && value !== 'awaiting_client' && value !== 'awaiting_internal') invalid();
    expected[field] = before!; patch[field] = value!;
  }
  return { operationId: input.operationId.toLowerCase(), expected, patch } as CoManagedTicketEditRequest;
}

/** Translate the admitted domain patch into the canonical native update. The row is
 * the one locked for this edit, so the attributes merge cannot lose a concurrent
 * customer change (e.g. the watch list). Changing the category clears the
 * subcategory, which is only valid under the previous parent. */
function toAuthorizedNativePatch(context: CoManagedSharedWorkContext, readContext: CoManagedSharedWorkContext,
  patch: CoManagedTicketEditPatch, row: any): CoManagedNativeTicketPatch {
  const { description, category_id, ...rest } = patch;
  const native: CoManagedNativeTicketPatch = { ...rest };
  if (description !== undefined) native.attributes = { ...(row.attributes && typeof row.attributes === 'object' ? row.attributes : {}), description };
  if (category_id !== undefined) {
    native.category_id = category_id;
    if (category_id !== row.category_id) {
      if (hidden(context, 'subcategory_id') || hidden(readContext, 'subcategory_id')) throw new CoManagedSharingRestrictionError();
      native.subcategory_id = null;
    }
  }
  return native;
}

async function ticketRow(context: CoManagedSharedWorkContext, extraColumns: string[] = []) {
  const row = await tenantDb(context.trx, context.resource.tenant).table('tickets').where('ticket_id', context.resource.id)
    .first('title', 'url', 'status_id', 'priority_id', 'due_date', 'response_state', 'category_id', 'attributes', 'board_id', 'master_ticket_id', ...extraColumns);
  if (!row) throw new CoManagedSharedWorkError();
  return row;
}
/** The editable fields are the intersection of the read and update decisions.
 * A category change clears the subcategory, so category also needs a visible subcategory. The rule
 * must not depend on the ticket's data, which would reveal whether a hidden subcategory exists. */
function policyAllows(context: CoManagedSharedWorkContext, readContext: CoManagedSharedWorkContext, field: CoManagedTicketEditField) {
  const visible = (name: keyof typeof fieldSources) => !hidden(context, name) && !hidden(readContext, name);
  return visible(field) && (field !== 'category_id' || visible('subcategory_id'));
}
function assertFieldsEditable(context: CoManagedSharedWorkContext, readContext: CoManagedSharedWorkContext,
  allowed: readonly CoManagedTicketEditField[], requested: readonly string[]) {
  const refused = requested.filter(field => !allowed.includes(field as CoManagedTicketEditField)) as CoManagedTicketEditField[];
  if (refused.some(field => !policyAllows(context, readContext, field))) throw new CoManagedSharingRestrictionError();
  if (refused.length) throw new CoManagedSharedWorkError();
}
async function editableFields(context: CoManagedSharedWorkContext, readContext: CoManagedSharedWorkContext, row: any) {
  const settings = await tenantDb(context.trx, context.resource.tenant).table('ticket_bundle_settings')
    .where('master_ticket_id', context.resource.id).forShare().first('mode');
  return fields.filter(field => policyAllows(context, readContext, field) &&
    (!['status_id', 'priority_id'].includes(field) || (!row.master_ticket_id && settings?.mode !== 'sync_updates')));
}
async function readEditor(context: CoManagedSharedWorkContext, editable: CoManagedTicketEditField[] = [],
  sharingRestricted = false): Promise<CoManagedTicketEditorState> {
  const owner = tenantDb(context.trx, context.resource.tenant), row = await ticketRow(context);
  const values: Record<string, string | null> = {};
  for (const field of fields) if (!hidden(context, field)) values[field] = fieldValue(row, field);
  const selectedOptions: CoManagedTicketEditorState['selectedOptions'] = {};
  if ('status_id' in values && row.status_id) {
    const status = await owner.table('statuses').where({ status_id: row.status_id, board_id: row.board_id, item_type: 'ticket' }).first('name');
    if (status) selectedOptions.status_id = { id: row.status_id, name: status.name };
  }
  if ('priority_id' in values && row.priority_id) {
    const priority = await owner.table('priorities').where({ priority_id: row.priority_id, item_type: 'ticket' }).first('priority_name');
    if (priority) selectedOptions.priority_id = { id: row.priority_id, name: priority.priority_name };
  }
  if ('category_id' in values && row.category_id) {
    const category = await owner.table('categories').where({ category_id: row.category_id }).first('category_name');
    if (category) selectedOptions.category_id = { id: row.category_id, name: category.category_name };
  }
  await assertCoManagedSessionUnexpired(context.trx, { ...context.actor, kind: 'session', sessionId: context.sessionId });
  if (editable.length) await assertCoManagedOperationalWrite(context.trx, context.resource.tenant);
  return { resource: context.resource, values: values as CoManagedTicketEditPatch, editableFields: editable, selectedOptions,
    ...(sharingRestricted ? { sharingRestricted: true as const } : {}) };
}

/** Acquire the write lock before the read lock for editable screens. Two screen
 * reads must never both hold SHARE and then attempt to upgrade to UPDATE. */
export async function getCoManagedTicketEditor(db: Knex, inputActor: CoManagedSessionActor, inputResource: CoManagedSharedResource): Promise<CoManagedTicketEditorState> {
  const actor = snapshotCoManagedSessionActor(inputActor), resource = ticketResource(inputResource);
  try {
    return await withCoManagedSharedWork(db, actor, resource, 'update', context =>
      withCoManagedSharedWork(context.trx, actor, resource, 'read', async readContext =>
        readEditor(readContext, await editableFields(context, readContext, await ticketRow(context)),
          !policyAllows(context, readContext, 'category_id'))));
  } catch (error) {
    if (!(error instanceof CoManagedSharedWorkError) && !(isCoManagedLifecycleError(error))) throw error;
    return withCoManagedSharedWork(db, actor, resource, 'read', context => readEditor(context));
  }
}

/** Picklists are customer-owned context for this editable ticket, not directory
 * access. Both action permissions and field redactions apply on every page. */
export async function searchCoManagedTicketEditOptions(db: Knex, inputActor: CoManagedSessionActor, inputResource: CoManagedSharedResource,
  input: { field: 'status_id' | 'priority_id' | 'category_id'; search?: string; afterId?: string }) {
  const actor = snapshotCoManagedSessionActor(inputActor), resource = ticketResource(inputResource);
  if (!input || !['status_id', 'priority_id', 'category_id'].includes(input.field) || (input.search !== undefined && (typeof input.search !== 'string' || input.search.length > 200)) ||
      (input.afterId !== undefined && !isCoManagedUuid(input.afterId))) throw new CoManagedTicketEditError('INVALID_TICKET_EDIT');
  const { field, search = '', afterId } = input;
  return withCoManagedSharedWork(db, actor, resource, 'update', context =>
    withCoManagedSharedWork(context.trx, actor, resource, 'read', async readContext => {
      const row = await ticketRow(context);
      if (!(await editableFields(context, readContext, row)).includes(field)) throw new CoManagedSharedWorkError();
      const owner = tenantDb(context.trx, resource.tenant);
      const name = { status_id: 'name', priority_id: 'priority_name', category_id: 'category_name' }[field];
      const table = { status_id: 'statuses', priority_id: 'priorities', category_id: 'categories' }[field];
      const query = owner.table(table).orderBy(field).limit(26);
      if (field === 'category_id') query.where({ board_id: row.board_id }).whereNull('parent_category');
      else query.where('item_type', 'ticket');
      if (field === 'status_id') query.where('board_id', row.board_id);
      // R3/F095: a priority's family must match the ticket's board, so the collaborator is offered
      // only what the write would accept. The board row is read on the same transaction.
      if (field === 'priority_id') {
        const board = await loadBoard(context.trx, resource.tenant, row.board_id);
        applyPriorityKindFilter(query, boardFieldKind(board?.priority_type));
      }
      if (afterId) query.where(field, '>', afterId);
      if (search) query.whereILike(name, `%${search.replace(/[\\%_]/g, '\\$&')}%`);
      const rows = await query.select(`${field} as id`, `${name} as name`);
      const options = rows.slice(0, 25).map(option => ({ id: option.id as string, name: option.name as string }));
      await assertCoManagedSessionUnexpired(context.trx, actor);
      await assertCoManagedOperationalWrite(context.trx, resource.tenant);
      return { options, nextAfterId: rows.length > 25 ? options.at(-1)!.id : null };
    }));
}

function ticketStatusOnBoard(context: CoManagedSharedWorkContext, boardId: string | null, statusId: string) {
  if (!boardId) return undefined;
  return tenantDb(context.trx, context.resource.tenant).table('statuses')
    .where({ status_id: statusId, board_id: boardId, item_type: 'ticket' }).forShare().first('is_closed');
}

async function normalizeBoardFields(context: CoManagedSharedWorkContext, row: { board_id: string }, patch: CoManagedTicketEditPatch) {
  const owner = tenantDb(context.trx, context.resource.tenant);
  if (patch.priority_id) {
    // The lock stays a SELECT … FOR SHARE on the row; the rule itself is the shared one (R3).
    if (!await owner.table('priorities').where({ priority_id: patch.priority_id, item_type: 'ticket' }).forShare().first('priority_id')) {
      throw new CoManagedTicketEditError('INVALID_TICKET_EDIT');
    }
    const priorityProblems = await findBoardFieldProblems(context.trx, context.resource.tenant, {
      boardId: row.board_id, priorityId: patch.priority_id,
    });
    if (priorityProblems.length > 0) throw new CoManagedTicketEditError('INVALID_TICKET_EDIT');
  }
  const normalizedPatch = { ...patch };
  // R2 lives in the shared rules module, which this package can import (the tickets package it
  // deliberately cannot). The row lock stays: the rule is shared, the read is still SELECT … FOR SHARE.
  if (patch.category_id) {
    const categoryId = await translateStandardCategoryForBoard(
      context.trx, context.resource.tenant, patch.category_id, row.board_id
    ) ?? patch.category_id;
    await owner.table('categories').where({ category_id: categoryId }).forShare().first('category_id');
    normalizedPatch.category_id = categoryId;
    const problems = await findBoardFieldProblems(context.trx, context.resource.tenant, {
      boardId: row.board_id, categoryId,
    });
    if (problems.length > 0) throw new CoManagedTicketEditError('INVALID_TICKET_EDIT');
  }
  return normalizedPatch;
}

interface TicketClosureFields {
  ticket_id: string;
  board_id: string | null;
  category_id: string | null;
  subcategory_id: string | null;
  priority_id: string | null;
  assigned_to: string | null;
}

/** Evaluate the pending status edit under the same read/update admission as the writer. */
export async function checkCoManagedTicketClosure<Result>(db: Knex, inputActor: CoManagedSessionActor, inputResource: CoManagedSharedResource,
  statusId: string, pending: Pick<CoManagedTicketEditPatch, 'category_id' | 'priority_id'>,
  evaluate: (context: CoManagedSharedWorkContext, closingTicket: TicketClosureFields | null) => Promise<Result>): Promise<Result> {
  const actor = snapshotCoManagedSessionActor(inputActor), resource = ticketResource(inputResource);
  const patch = { ...pending, status_id: statusId };
  return withCoManagedSharedWork(db, actor, resource, 'update', context =>
    withCoManagedSharedWork(context.trx, actor, resource, 'read', async readContext => {
      const row = await ticketRow(context, ['subcategory_id', 'assigned_to']);
      const allowed = await editableFields(context, readContext, row);
      assertFieldsEditable(context, readContext, allowed, Object.keys(patch));
      if (!isCoManagedUuid(statusId) || Object.values(pending).some(value => value !== null && !isCoManagedUuid(value))) {
        throw new CoManagedTicketEditError('INVALID_TICKET_EDIT');
      }
      const target = await ticketStatusOnBoard(context, row.board_id, statusId);
      if (!target) throw new CoManagedTicketEditError('INVALID_TICKET_EDIT');
      const current = row.status_id && await tenantDb(context.trx, resource.tenant).table('statuses')
        .where({ status_id: row.status_id }).forShare().first('is_closed');
      const normalizedPatch = await normalizeBoardFields(context, row, patch);
      const effective = { ...row, ...toAuthorizedNativePatch(context, readContext, normalizedPatch, row) };
      const result = await evaluate(context, target.is_closed && !current?.is_closed ? {
        ticket_id: resource.id,
        board_id: row.board_id,
        category_id: effective.category_id ?? null,
        subcategory_id: effective.subcategory_id ?? null,
        priority_id: effective.priority_id ?? null,
        assigned_to: row.assigned_to ?? null,
      } : null);
      await assertCoManagedSessionUnexpired(context.trx, actor);
      await assertCoManagedOperationalWrite(context.trx, resource.tenant);
      return result;
    }));
}

/** The application supplies the existing canonical mutation engine. The domain
 * retains qualified authority, baseline checking and receipt atomicity; it does
 * not create a shadow ticket or import the tickets package back into its model. */
export async function editCoManagedTicket(db: Knex, inputActor: CoManagedSessionActor, inputResource: CoManagedSharedResource,
  input: CoManagedTicketEditRequest, apply: (context: CoManagedTicketEditContext, patch: CoManagedNativeTicketPatch) => Promise<void>): Promise<CoManagedTicketEditReceipt> {
  const actor = snapshotCoManagedSessionActor(inputActor), resource = ticketResource(inputResource), request = snapshotRequest(input);
  // LEVERAGE: pattern co-managed-command-receipt — shared edits and private notes
  // share retry semantics while retaining different receipt ownership.
  const hash = createHash('sha256').update(JSON.stringify({ resource, actor: { tenant: actor.tenant, userId: actor.userId }, command: 'ticket_edit', request })).digest('hex');
  try {
    return await withCoManagedSharedWork(db, actor, resource, 'update', context =>
      withCoManagedSharedWork(context.trx, actor, resource, 'read', async readContext => {
        const owner = tenantDb(context.trx, resource.tenant), row = await ticketRow(context);
        const allowed = await editableFields(context, readContext, row);
        assertFieldsEditable(context, readContext, allowed, Object.keys(request.patch));
        const previous = await owner.table('co_management_command_receipts').where('operation_id', request.operationId).forShare().first();
        if (previous) {
          if (previous.request_hash !== hash) throw new CoManagedTicketEditError('TICKET_EDIT_OPERATION_CONFLICT');
          await assertCoManagedSessionUnexpired(context.trx, actor);
          await assertCoManagedOperationalWrite(context.trx, resource.tenant);
          return { operationId: request.operationId, appliedAt: normalizeValue(previous.applied_at)! };
        }
        if (Object.entries(request.expected).some(([field, value]) => fieldValue(row, field as CoManagedTicketEditField) !== value)) throw new CoManagedTicketEditError('TICKET_EDIT_CONFLICT');
        if (request.patch.status_id && !await ticketStatusOnBoard(context, row.board_id, request.patch.status_id)) {
          throw new CoManagedTicketEditError('INVALID_TICKET_EDIT');
        }
        const normalizedPatch = await normalizeBoardFields(context, row, request.patch);
        const nativePatch = toAuthorizedNativePatch(context, readContext, normalizedPatch, row);
        const actorReferenceId = await ensureCoManagedActorReference(context);
        const assertWriteAuthority = async (trx: Knex.Transaction) => {
          if (trx !== context.trx) throw new CoManagedSharedWorkError();
          await assertCoManagedSessionUnexpired(trx, actor);
          await assertCoManagedOperationalWrite(trx, resource.tenant);
        };
        await assertWriteAuthority(context.trx);
        await apply({ ...context, actorReferenceId, assertWriteAuthority }, nativePatch);
        // write-admission: exempt — append-only receipt of the edit, admitted by assertWriteAuthority above
        const [receipt] = await owner.table('co_management_command_receipts').insert({ tenant: resource.tenant, operation_id: request.operationId,
          relationship_id: resource.relationshipId, resource_type: 'ticket', resource_id: resource.id, actor_tenant: actor.tenant,
          actor_user_id: actor.userId, command_type: 'ticket_edit', request_hash: hash, applied_at: context.trx.raw('clock_timestamp()'),
        }).returning('applied_at');
        await assertWriteAuthority(context.trx);
        return { operationId: request.operationId, appliedAt: normalizeValue(receipt.applied_at)! };
      }));
  } catch (error) {
    // A UUID reused concurrently for another resource aborts the entire owning
    // transaction, including its canonical edit and after-commit effects.
    if ((error as { code?: string; constraint?: string })?.code === '23505' &&
        (error as { constraint?: string }).constraint === 'co_management_command_receipts_pkey') throw new CoManagedTicketEditError('TICKET_EDIT_OPERATION_CONFLICT');
    throw error;
  }
}
