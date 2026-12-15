import { createHash, randomUUID } from 'node:crypto';
import type { Knex } from 'knex';
import { tenantDb, tenantTableMetadata, withTransaction } from '@alga-psa/db';
import User from '@alga-psa/db/models/user';
import { reserveCoManagedWorkspace, getCoManagedEntitlementState, invalidateCoManagedAwaitingAcceptance } from '@alga-psa/licensing';
import { readCoManagedAcceptanceScope, coManagedScopeFingerprint } from './acceptanceScope';

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export interface CoManagedProvisioningRequest {
  sponsorTenant: string;
  operationId: string;
  requestedBy: string;
  clientId: string;
  workspaceName: string;
  administrator: { firstName: string; lastName: string; email: string };
  seats: number;
  visibilityMode: 'board_scope' | 'escalation_only';
  escalationBoardId: string;
}
export interface CoManagedProvisioningOperation {
  tenant: string;
  operation_id: string;
  allocation_id: string;
  customer_tenant: string;
  relationship_id: string;
  requested_by: string;
  escalation_board_id: string;
  customer_board_id: string;
  customer_client_id: string;
  administrator_invitation_id: string;
  request_fingerprint: string;
  request: Omit<CoManagedProvisioningRequest, 'sponsorTenant' | 'operationId' | 'requestedBy'>;
  state: 'queued' | 'provisioning' | 'pending_acceptance' | 'failed' | 'cleanup_requested' | 'cancelled';
  step: string | null;
  error_code: string | null;
}

export class CoManagedProvisioningError extends Error {
  constructor(public readonly code: 'INVALID_REQUEST' | 'OPERATION_CONFLICT' | 'OPERATION_NOT_FOUND' |
    'ACTOR_NOT_FOUND' | 'DESTINATION_NOT_FOUND' | 'OPERATION_CLOSED' | 'RELATIONSHIP_ACTIVE' |
    'CLEANUP_INCOMPLETE' | 'RESERVATION_NOT_FOUND' | 'CAPACITY_UNAVAILABLE' |
    'ADMINISTRATOR_EMAIL_IN_USE' | 'ADMINISTRATOR_EMAIL_PENDING' | 'CLIENT_NOT_FOUND' | 'SETUP_CANCELLING' | 'RESEND_LIMIT_REACHED') {
    super({ INVALID_REQUEST: 'Provide a workspace name, customer administrator, and valid provisioning details.',
      OPERATION_CONFLICT: 'This provisioning operation was started with different details.',
      OPERATION_NOT_FOUND: 'Provisioning operation not found.', ACTOR_NOT_FOUND: 'An active internal sponsor user is required.',
      DESTINATION_NOT_FOUND: 'Select an active escalation board in the sponsoring workspace.',
      OPERATION_CLOSED: 'This provisioning operation cannot run in its current state.',
      RELATIONSHIP_ACTIVE: 'An accepted relationship must use the customer departure process.',
      CLEANUP_INCOMPLETE: 'Customer workspace cleanup must complete before releasing its seats.',
      RESERVATION_NOT_FOUND: 'The provisioning reservation is no longer valid.',
      CAPACITY_UNAVAILABLE: 'Restore the sponsoring Pro license and co-managed capacity before provisioning.',
      ADMINISTRATOR_EMAIL_IN_USE: 'This administrator email already belongs to a user in another workspace. Use a different email address.',
      ADMINISTRATOR_EMAIL_PENDING: 'This administrator email has a pending invitation to another workspace. Use a different email address, or cancel that setup first.',
      CLIENT_NOT_FOUND: 'This client is no longer available.',
      RESEND_LIMIT_REACHED: 'The invitation has already been resent once. Ask the administrator to check their spam folder or contact support.',
      SETUP_CANCELLING: 'The previous setup for this client is still being cancelled. Try again once cleanup finishes.',
    }[code]);
    this.name = 'CoManagedProvisioningError';
  }
}

function normalizeRequest(input: CoManagedProvisioningRequest): CoManagedProvisioningOperation['request'] {
  if (![input.sponsorTenant, input.operationId, input.requestedBy, input.clientId, input.escalationBoardId].every(id => uuid.test(id)) ||
      !Number.isSafeInteger(input.seats) || input.seats < 1 || input.seats > 2147483647 ||
      !['board_scope', 'escalation_only'].includes(input.visibilityMode)) throw new CoManagedProvisioningError('INVALID_REQUEST');
  const text = (value: unknown, max: number) => {
    if (typeof value !== 'string' || !value.trim() || value.trim().length > max) throw new CoManagedProvisioningError('INVALID_REQUEST');
    return value.trim();
  };
  const email = text(input.administrator?.email, 254).toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new CoManagedProvisioningError('INVALID_REQUEST');
  return { clientId: input.clientId, workspaceName: text(input.workspaceName, 200),
    administrator: { firstName: text(input.administrator?.firstName, 100), lastName: text(input.administrator?.lastName, 100), email },
    seats: input.seats, visibilityMode: input.visibilityMode, escalationBoardId: input.escalationBoardId };
}

/** Caller authorizes sponsor administration and client access before entering.
 * This durable record contains no password, invitation token, or customer login.
 * Both reservation and full request commit together before scheduling a worker. */
/** Identity of a provisioning request's details, as stored in request_fingerprint. */
export function coManagedProvisioningFingerprint(input: CoManagedProvisioningRequest): string {
  return createHash('sha256').update(JSON.stringify(normalizeRequest(input))).digest('hex');
}

export async function prepareCoManagedProvisioning(db: Knex, input: CoManagedProvisioningRequest): Promise<CoManagedProvisioningOperation> {
  const request = normalizeRequest(input);
  const fingerprint = coManagedProvisioningFingerprint(input);
  return db.transaction(async trx => {
    const reservation = await reserveCoManagedWorkspace(trx, { ...input, visibilityMode: request.visibilityMode });
    const sponsor = tenantDb(trx, input.sponsorTenant);
    const actor = await sponsor.table('users').where({ user_id: input.requestedBy, user_type: 'internal', is_inactive: false }).first();
    if (!actor) throw new CoManagedProvisioningError('ACTOR_NOT_FOUND');
    const existing: CoManagedProvisioningOperation | undefined = await sponsor.table('co_managed_provisioning_operations')
      .where('operation_id', input.operationId).first();
    if (existing) {
      if (existing.request_fingerprint !== fingerprint) throw new CoManagedProvisioningError('OPERATION_CONFLICT');
      return existing;
    }
    if (reservation.state !== 'reserved') throw new CoManagedProvisioningError('OPERATION_CLOSED');
    // The customer administrator becomes an internal user of the new
    // workspace, and internal users sign in by email with no tenant: the email
    // must not already identify, or be promised to, an account elsewhere.
    const claim = await User.findInternalEmailClaim(request.administrator.email, { db: trx, excludeOperationId: input.operationId });
    if (claim?.kind === 'user') throw new CoManagedProvisioningError('ADMINISTRATOR_EMAIL_IN_USE');
    // An unexpired team invitation claims it too: whichever invitee signs up
    // first creates the account, and this workspace could then never be
    // claimed, holding its seats.
    const pendingInvitation = await tenantDb(trx, input.sponsorTenant)
      .unscoped('user_invitations', 'internal user emails are unique across tenants, including pending invitations')
      .whereRaw('lower(trim(email)) = ?', [request.administrator.email]).whereNull('used_at')
      .where('expires_at', '>', trx.fn.now()).first('invitation_id');
    if (claim || pendingInvitation) throw new CoManagedProvisioningError('ADMINISTRATOR_EMAIL_PENDING');
    const board = await sponsor.table('boards').where({ board_id: input.escalationBoardId, is_inactive: false }).forShare().first();
    if (!board) throw new CoManagedProvisioningError('DESTINATION_NOT_FOUND');
    // write-admission: exempt — co-managed provisioning lifecycle state, written by its owning state machine under the operation lock
    const [operation] = await sponsor.table('co_managed_provisioning_operations').insert({
      tenant: input.sponsorTenant, operation_id: input.operationId, allocation_id: reservation.allocation_id,
      customer_tenant: reservation.customer_tenant, relationship_id: reservation.relationship_id,
      requested_by: input.requestedBy, escalation_board_id: request.escalationBoardId,
      customer_board_id: randomUUID(), customer_client_id: randomUUID(), administrator_invitation_id: randomUUID(),
      request_fingerprint: fingerprint, request, state: 'queued',
    }).returning('*');
    const scope = { visibilityMode: request.visibilityMode, escalationBoardId: request.escalationBoardId,
      customerBoardId: operation.customer_board_id };
    // write-admission: exempt — co-managed provisioning lifecycle state, written by its owning state machine under the operation lock
    await tenantDb(trx, reservation.customer_tenant).table('co_management_relationship_events').insert({
      tenant: reservation.customer_tenant, event_id: randomUUID(), relationship_id: reservation.relationship_id,
      actor_tenant: input.sponsorTenant, actor_user_id: input.requestedBy, event_type: 'requested', revision: 1,
      scope, scope_fingerprint: createHash('sha256').update(JSON.stringify(scope)).digest('hex'),
    });
    return operation;
  });
}

async function lockOperation(trx: Knex.Transaction, sponsorTenant: string, operationId: string, allowCompleted = false): Promise<CoManagedProvisioningOperation> {
  const sponsor = tenantDb(trx, sponsorTenant);
  // Capacity mutations use entitlement -> sponsor -> operation -> relationship.
  await sponsor.table('co_managed_entitlements').forUpdate().first();
  await sponsor.table('tenants').forShare().first();
  const operation: CoManagedProvisioningOperation | undefined = await sponsor.table('co_managed_provisioning_operations')
    .where('operation_id', operationId).forUpdate().first();
  if (!operation) throw new CoManagedProvisioningError('OPERATION_NOT_FOUND');
  const relationship = await tenantDb(trx, operation.customer_tenant).table('co_management_relationships')
    .where('relationship_id', operation.relationship_id).forUpdate().first();
  if (!relationship || relationship.sponsor_tenant !== sponsorTenant) throw new CoManagedProvisioningError('RESERVATION_NOT_FOUND');
  if (relationship.state === 'active' && !(allowCompleted && operation.state === 'pending_acceptance')) throw new CoManagedProvisioningError('RELATIONSHIP_ACTIVE');
  if (relationship.ended_at && operation.state !== 'cancelled') throw new CoManagedProvisioningError('OPERATION_CLOSED');
  return operation;
}

async function assertProvisioningCapacity(trx: Knex.Transaction, sponsorTenant: string): Promise<void> {
  const sponsor = tenantDb(trx, sponsorTenant);
  const owner = await sponsor.table('tenants').first();
  const entitlement = await sponsor.table('co_managed_entitlements').first();
  const capacity = await getCoManagedEntitlementState(trx, sponsorTenant);
  if (owner?.product_code !== 'psa' || (entitlement?.source === 'hosted' && owner.plan !== 'pro') ||
      capacity.isReadOnly || capacity.graceEndsAt || capacity.capacity < capacity.allocated ||
      await sponsor.table('co_management_relationships').whereNull('ended_at').first()) {
    throw new CoManagedProvisioningError('CAPACITY_UNAVAILABLE');
  }
}

/** Database-only worker steps commit their changes and progress atomically.
 * Network delivery is a separate idempotent step, outside this transaction. */
const provisioningSteps = ['tenant', 'seeds', 'settings', 'administrator_invitation'] as const;
export async function runCoManagedProvisioningStep<T>(db: Knex, sponsorTenant: string, operationId: string,
  step: typeof provisioningSteps[number],
  work: (trx: Knex.Transaction, operation: CoManagedProvisioningOperation) => Promise<T>): Promise<
    { skipped: true } | { skipped: false; result: T }
  > {
  return withTransaction(db, async trx => {
    const operation = await lockOperation(trx, sponsorTenant, operationId, true);
    if (operation.state === 'pending_acceptance' && operation.step === 'administrator_invitation') return { skipped: true };
    if (!['queued', 'provisioning', 'failed'].includes(operation.state)) throw new CoManagedProvisioningError('OPERATION_CLOSED');
    const completed = provisioningSteps.indexOf(operation.step as typeof provisioningSteps[number]);
    const requested = provisioningSteps.indexOf(step);
    if (requested < 0 || requested > completed + 1) throw new CoManagedProvisioningError('OPERATION_CLOSED');
    if (requested <= completed) return { skipped: true };
    await assertProvisioningCapacity(trx, sponsorTenant);
    const allocation = await tenantDb(trx, sponsorTenant).table('co_managed_allocations')
      .where({ allocation_id: operation.allocation_id, customer_tenant: operation.customer_tenant,
        relationship_id: operation.relationship_id, state: 'reserved' }).first();
    if (!allocation) throw new CoManagedProvisioningError('RESERVATION_NOT_FOUND');
    const result = await work(trx, operation);
    // write-admission: exempt — co-managed provisioning lifecycle state, written by its owning state machine under the operation lock
    await tenantDb(trx, sponsorTenant).table('co_managed_provisioning_operations').where('operation_id', operationId)
      .update({ state: 'provisioning', step, error_code: null, updated_at: trx.fn.now() });
    return { skipped: false, result };
  });
}

/** A failure keeps its reservation until a worker proves cleanup completed. */
export async function recordCoManagedProvisioningFailure(db: Knex, sponsorTenant: string, operationId: string): Promise<void> {
  await db.transaction(async trx => {
    const operation = await lockOperation(trx, sponsorTenant, operationId);
    if (!['queued', 'provisioning', 'failed'].includes(operation.state)) return;
    // write-admission: exempt — co-managed provisioning lifecycle state, written by its owning state machine under the operation lock
    await tenantDb(trx, sponsorTenant).table('co_managed_provisioning_operations').where('operation_id', operationId)
      .update({ state: 'failed', error_code: 'PROVISIONING_FAILED', updated_at: trx.fn.now() });
  });
}

/** Signup and cleanup share the seat/operation lock order. Once the customer
 * claims an account, an MSP may no longer erase the workspace through setup. */
async function assertProvisioningCleanupEligible(trx: Knex.Transaction, operation: CoManagedProvisioningOperation): Promise<void> {
  if (operation.customer_tenant === operation.tenant) throw new CoManagedProvisioningError('RESERVATION_NOT_FOUND');
  const customer = tenantDb(trx, operation.customer_tenant);
  const owner = await customer.table('tenants').forUpdate().first('product_code');
  if (owner && owner.product_code !== 'co_managed') throw new CoManagedProvisioningError('OPERATION_CLOSED');
  const allocation = await tenantDb(trx, operation.tenant).table('co_managed_allocations').where({
    allocation_id: operation.allocation_id, operation_id: operation.operation_id, customer_tenant: operation.customer_tenant,
    relationship_id: operation.relationship_id, state: 'reserved',
  }).forUpdate().first();
  if (!allocation) throw new CoManagedProvisioningError('RESERVATION_NOT_FOUND');
  // A claimed administrator account does not block cancellation: until the
  // customer accepts, the workspace is the MSP's unactivated proposal, and
  // cleanup deletes the account along with it. Acceptance holds the same
  // relationship lock and requires pending_acceptance, so the two cannot both win.
  await customer.table('user_invitations').where('invitation_id', operation.administrator_invitation_id).forUpdate().first('used_at');
  if (await customer.table('co_management_relationships').whereNot('relationship_id', operation.relationship_id).first())
    throw new CoManagedProvisioningError('RESERVATION_NOT_FOUND');
}

export async function requestCoManagedProvisioningCleanup(db: Knex, sponsorTenant: string, operationId: string): Promise<void> {
  await db.transaction(async trx => {
    const operation = await lockOperation(trx, sponsorTenant, operationId);
    if (operation.state === 'cancelled') return;
    await assertProvisioningCleanupEligible(trx, operation);
    // write-admission: exempt — co-managed provisioning lifecycle state, written by its owning state machine under the operation lock
    await tenantDb(trx, sponsorTenant).table('co_managed_provisioning_operations').where('operation_id', operationId)
      .update({ state: 'cleanup_requested', updated_at: trx.fn.now() });
  });
}

/** Trusted worker adapter deletes the qualified unclaimed workspace and proves
 * cleanup in one transaction. A lost acknowledgment is a harmless exact retry. */
export async function runCoManagedProvisioningCleanup(db: Knex, sponsorTenant: string, operationId: string,
  cleanup: (trx: Knex.Transaction, operation: CoManagedProvisioningOperation) => Promise<void>): Promise<void> {
  if (![sponsorTenant, operationId].every(id => uuid.test(id))) throw new CoManagedProvisioningError('INVALID_REQUEST');
  let customerTenant: string | undefined;
  await db.transaction(async trx => {
    const operation = await lockOperation(trx, sponsorTenant, operationId);
    if (operation.state === 'cancelled') return;
    if (operation.state !== 'cleanup_requested') throw new CoManagedProvisioningError('OPERATION_CLOSED');
    await assertProvisioningCleanupEligible(trx, operation);
    await cleanup(trx, operation);
    await completeCoManagedProvisioningCleanup(trx, sponsorTenant, operationId);
    customerTenant = operation.customer_tenant;
  });
  if (customerTenant) invalidateCoManagedAwaitingAcceptance(customerTenant);
}

export async function recordCoManagedProvisioningCleanupFailure(db: Knex, sponsorTenant: string, operationId: string): Promise<void> {
  // write-admission: exempt — co-managed provisioning lifecycle state, written by its owning state machine under the operation lock
  await tenantDb(db, sponsorTenant).table('co_managed_provisioning_operations')
    .where({ operation_id: operationId, state: 'cleanup_requested' })
    .update({ error_code: 'PROVISIONING_CLEANUP_FAILED', updated_at: db.fn.now() });
}

/** Final cleanup acknowledgement, after deleting the unactivated workspace.
 * Merely receiving a cancel/failure signal is never proof its data is gone. */
export async function completeCoManagedProvisioningCleanup(db: Knex, sponsorTenant: string, operationId: string): Promise<void> {
  let customerTenant: string | undefined;
  await db.transaction(async trx => {
    const operation = await lockOperation(trx, sponsorTenant, operationId);
    if (operation.state === 'cancelled') return;
    if (operation.state !== 'cleanup_requested') throw new CoManagedProvisioningError('OPERATION_CLOSED');
    await assertProvisioningCleanupEligible(trx, operation);
    const customer = tenantDb(trx, operation.customer_tenant);
    if (await customer.table('tenants').first()) throw new CoManagedProvisioningError('CLEANUP_INCOMPLETE');
    const existingTables = await trx('information_schema.tables').where({ table_schema: 'public', table_type: 'BASE TABLE' }).pluck('table_name');
    for (const table of existingTables) {
      if (table === 'co_management_relationships' || tenantTableMetadata[table]?.scope !== 'tenant') continue;
      if (await customer.table(table).first()) throw new CoManagedProvisioningError('CLEANUP_INCOMPLETE');
    }
    // write-admission: exempt — co-managed provisioning lifecycle state, written by its owning state machine under the operation lock
    await customer.table('co_management_relationships').where('relationship_id', operation.relationship_id)
      .update({ state: 'terminated', ended_at: trx.fn.now(), updated_at: trx.fn.now(), revision: trx.raw('revision + 1') });
    // write-admission: exempt — co-managed provisioning lifecycle state, written by its owning state machine under the operation lock
    await tenantDb(trx, sponsorTenant).table('co_managed_allocations')
      .where({ allocation_id: operation.allocation_id, customer_tenant: operation.customer_tenant, relationship_id: operation.relationship_id })
      .whereNot('state', 'released').update({ state: 'released', released_at: trx.fn.now(), updated_at: trx.fn.now() });
    // write-admission: exempt — co-managed provisioning lifecycle state, written by its owning state machine under the operation lock
    await tenantDb(trx, sponsorTenant).table('co_managed_provisioning_operations').where('operation_id', operationId)
      .update({ state: 'cancelled', error_code: null, updated_at: trx.fn.now() });
    customerTenant = operation.customer_tenant;
  });
  // After commit: the customer workspace no longer exists, so any cached
  // awaiting-acceptance answer for it is stale.
  if (customerTenant) invalidateCoManagedAwaitingAcceptance(customerTenant);
}

/** Prepare the exact scope the customer administrator will review. A prepared
 * board scope is not an access grant until the relationship is accepted.
 * A setup that failed here (capacity in grace, a transient database error)
 * resumes here: every earlier step is already committed and skipped. */
export async function finalizeCoManagedProvisioning(db: Knex, sponsorTenant: string, operationId: string): Promise<void> {
  await db.transaction(async trx => {
    const operation = await lockOperation(trx, sponsorTenant, operationId, true);
    if (operation.state === 'pending_acceptance') return;
    if (!['provisioning', 'failed'].includes(operation.state) || operation.step !== 'administrator_invitation') {
      throw new CoManagedProvisioningError('OPERATION_CLOSED');
    }
    await assertProvisioningCapacity(trx, sponsorTenant);
    const customer = tenantDb(trx, operation.customer_tenant);
    // Delivery runs only after this step, so an invitation that expired while
    // the setup was stuck was never sent: renew it rather than strand the setup.
    await customer.table('user_invitations').where({ invitation_id: operation.administrator_invitation_id, used_at: null })
      .where('expires_at', '<=', trx.fn.now()).update({ expires_at: trx.raw("now() + interval '24 hours'") });
    const owner = await customer.table('tenants').where('product_code', 'co_managed').first();
    const board = await customer.table('boards').where({ board_id: operation.customer_board_id, is_inactive: false }).first();
    const invitation = await customer.table('user_invitations').where({ invitation_id: operation.administrator_invitation_id,
      email: operation.request.administrator.email, used_at: null }).where('expires_at', '>', trx.fn.now()).first();
    const destination = await tenantDb(trx, sponsorTenant).table('boards').where({ board_id: operation.escalation_board_id, is_inactive: false }).first();
    if (!owner || !board || !invitation || !destination) throw new CoManagedProvisioningError('RESERVATION_NOT_FOUND');
    // write-admission: exempt — co-managed provisioning lifecycle state, written by its owning state machine under the operation lock
    await customer.table('co_management_relationships').where('relationship_id', operation.relationship_id)
      .update({ state: 'pending_acceptance', escalation_board_id: operation.escalation_board_id, updated_at: trx.fn.now() });
    if (operation.request.visibilityMode === 'board_scope') {
      // write-admission: exempt — co-managed provisioning lifecycle state, written by its owning state machine under the operation lock
      await customer.table('co_management_board_scopes').insert({ tenant: operation.customer_tenant,
        relationship_id: operation.relationship_id, board_id: operation.customer_board_id, can_collaborate: true,
      }).onConflict(['tenant', 'relationship_id', 'board_id']).ignore();
    }
    // The receipt of what the customer will review. Revision 1 shares its key
    // space with `requested`; the event type keeps them distinct, and a replay
    // never reaches here (pending_acceptance returned early above).
    const relationship = await customer.table('co_management_relationships').where('relationship_id', operation.relationship_id).first();
    const scope = await readCoManagedAcceptanceScope(trx, relationship, true);
    // write-admission: exempt — co-managed provisioning lifecycle state, written by its owning state machine under the operation lock
    await customer.table('co_management_relationship_events').insert({ tenant: operation.customer_tenant, event_id: randomUUID(),
      relationship_id: operation.relationship_id, actor_tenant: sponsorTenant, actor_user_id: operation.requested_by,
      event_type: 'prepared', revision: 1, scope, scope_fingerprint: coManagedScopeFingerprint(scope),
    }).onConflict(['tenant', 'relationship_id', 'revision', 'event_type']).ignore();
    // write-admission: exempt — co-managed provisioning lifecycle state, written by its owning state machine under the operation lock
    await tenantDb(trx, sponsorTenant).table('co_managed_provisioning_operations').where('operation_id', operationId)
      .update({ state: 'pending_acceptance', error_code: null, updated_at: trx.fn.now() });
  });
}
