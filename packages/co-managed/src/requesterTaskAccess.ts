import type { Knex } from 'knex';
import { tenantDb, withTransaction } from '@alga-psa/db';
import { assertCoManagedOperationalWrite, getCoManagedOperationalState } from '@alga-psa/licensing/lifecycle';
import { applyProjectVisibilityFilter } from '@alga-psa/authorization/portal/visibility';
import { getClientContactVisibilityContext } from '@alga-psa/authorization/portal/visibility.server';
import { DEFAULT_CLIENT_PORTAL_CONFIG } from '@alga-psa/types';
import { requesterSharedTaskIds, isRequesterTaskSharedWork } from './requesterSharedWork';
import { CoManagedSharedWorkError, isCoManagedUuid, snapshotCoManagedSessionActor, assertCoManagedSessionUnexpired, type CoManagedSessionActor } from './sharedWorkIdentity';

const deny = (): never => { throw new CoManagedSharedWorkError(); };
export interface RequesterTaskTarget { projectId: string; taskId: string }
export interface RequesterTaskRecipient { kind: 'requester_task_recipient'; tenant: string; userId: string }
type Actor = CoManagedSessionActor | RequesterTaskRecipient;
type Access<A extends Actor> = { trx: Knex.Transaction; actor: A; target: RequesterTaskTarget; user: any; canWrite: boolean; assertCurrent(): Promise<void> };
export type RequesterTaskSessionAccess = Access<CoManagedSessionActor>;
export type RequesterTaskRecipientAccess = Access<RequesterTaskRecipient>;
function targetSnapshot(input: RequesterTaskTarget): RequesterTaskTarget {
  if (!input || Object.keys(input).some(key => !['projectId', 'taskId'].includes(key)) || ![input.projectId, input.taskId].every(isCoManagedUuid)) deny();
  return { projectId: input.projectId.toLowerCase(), taskId: input.taskId.toLowerCase() };
}
async function portalPermission(trx: Knex.Transaction, actor: Actor, resource: string, action: string) {
  const own = tenantDb(trx, actor.tenant), query = own.table('user_roles as ur').where('ur.user_id', actor.userId);
  own.tenantJoin(query, 'roles as r', 'ur.role_id', 'r.role_id');
  own.tenantJoin(query, 'role_permissions as rp', 'r.role_id', 'rp.role_id');
  own.tenantJoin(query, 'permissions as p', 'rp.permission_id', 'p.permission_id');
  return Boolean(await query.where({ 'r.client': true, 'p.client': true, 'p.resource': resource, 'p.action': action }).forShare().first('p.permission_id'));
}

/** Browser writes still require a tracked, unexpired requester session. */
export function withRequesterTaskAccess<T>(db: Knex, inputActor: CoManagedSessionActor, input: RequesterTaskTarget,
  write: boolean, work: (context: RequesterTaskSessionAccess) => Promise<T>): Promise<T> {
  return withRequesterTaskPrincipal(db, snapshotCoManagedSessionActor(inputActor), targetSnapshot(input), write, work);
}
/** Background mail gets only a current owner's read boundary, never a borrowed
 * session or a write principal. No live MSP relationship is required. */
export function withRequesterTaskRecipientAccess<T>(db: Knex, input: RequesterTaskRecipient, target: RequesterTaskTarget,
  work: (context: RequesterTaskRecipientAccess) => Promise<T>): Promise<T> {
  if (!input || input.kind !== 'requester_task_recipient' || ![input.tenant, input.userId].every(isCoManagedUuid)) deny();
  const actor: RequesterTaskRecipient = { kind: 'requester_task_recipient', tenant: input.tenant.toLowerCase(), userId: input.userId.toLowerCase() };
  return withRequesterTaskPrincipal(db, actor, targetSnapshot(target), false, work);
}

/** Everything that proves this principal may see this project, shared by the task and the project-level read. */
async function requesterVisibleTasks(trx: Knex.Transaction, actor: Actor, projectId: string, write: boolean) {
  const lifecycle = await getCoManagedOperationalState(trx, actor.tenant);
  if (write) await assertCoManagedOperationalWrite(trx, actor.tenant);
  const own = tenantDb(trx, actor.tenant), workspace = await own.table('tenants').forShare().first('product_code', 'suspended_at');
  if (!workspace || !['psa', 'co_managed'].includes(workspace.product_code) || workspace.suspended_at) deny();
  const user = await own.table('users').where({ user_id: actor.userId, user_type: 'client', is_inactive: false }).forShare().first();
  if (!user?.contact_id) deny();
  if (actor.kind === 'session') {
    if (!await own.table('sessions').where({ session_id: actor.sessionId, user_id: actor.userId }).whereNull('revoked_at').forShare().first('session_id')) deny();
    await assertCoManagedSessionUnexpired(trx, actor);
  }
  const contact = await own.table('contacts').where('contact_name_id', user.contact_id).forShare().first('client_id', 'is_inactive');
  if (!contact?.client_id || contact.is_inactive === true || !await portalPermission(trx, actor, 'project', 'read')) deny();
  const visibility = await getClientContactVisibilityContext(trx, actor.tenant, user.contact_id).catch(() => deny());
  const projectQuery = applyProjectVisibilityFilter(
    own.table('projects').where({ project_id: projectId, client_id: contact.client_id, is_inactive: false }),
    visibility,
    { clientColumn: 'projects.client_id', contactColumn: 'projects.contact_name_id' },
  );
  const project = await (write ? projectQuery.forUpdate() : projectQuery.forShare()).first('client_portal_config');
  if (!project || (project.client_portal_config ?? DEFAULT_CLIENT_PORTAL_CONFIG).show_tasks !== true) deny();

  const visibleTasks = own.table('project_tasks as task').where('phase.project_id', projectId);
  own.tenantJoin(visibleTasks, 'project_phases as phase', 'task.phase_id', 'phase.phase_id');
  own.tenantJoin(visibleTasks, 'project_status_mappings as psm', 'task.project_status_mapping_id', 'psm.project_status_mapping_id');
  visibleTasks.where('psm.is_visible', true);
  return { lifecycle, user, productCode: workspace.product_code as string, visibleTasks };
}

/** The task ids of one project that the requester may open a thread on: visible, and shared work. Serves the portal button. */
export async function listRequesterSharedTaskIds(db: Knex, inputActor: CoManagedSessionActor, projectId: string): Promise<string[]> {
  const actor = snapshotCoManagedSessionActor(inputActor);
  if (!isCoManagedUuid(projectId)) deny();
  return withTransaction(db, async trx => {
    const { productCode, visibleTasks } = await requesterVisibleTasks(trx, actor, projectId.toLowerCase(), false);
    const rows = await visibleTasks.forShare('task', 'phase', 'psm').select('task.task_id') as Array<{ task_id: string }>;
    return [...await requesterSharedTaskIds(trx, actor.tenant, productCode, rows.map(row => row.task_id))];
  });
}

async function withRequesterTaskPrincipal<T, A extends Actor>(db: Knex, actor: A, target: RequesterTaskTarget,
  write: boolean, work: (context: Access<A>) => Promise<T>): Promise<T> {
  if (write && actor.kind !== 'session') deny();
  return withTransaction(db, async trx => {
    const { lifecycle, user, productCode, visibleTasks } = await requesterVisibleTasks(trx, actor, target.projectId, write);
    const task = visibleTasks.where('task.task_id', target.taskId);
    // Keep the visible mapping locked with the task so it cannot be hidden until admission completes.
    if (!await (write ? task.forUpdate('task', 'phase', 'psm') : task.forShare('task', 'phase', 'psm')).first('task.task_id')) deny();
    // The same predicate the portal uses to show the button: a sponsor's native project gets the ordinary deny.
    if (!await isRequesterTaskSharedWork(trx, actor.tenant, productCode, target.taskId)) deny();
    const canWrite = actor.kind === 'session' && lifecycle.canWrite && await portalPermission(trx, actor, 'project_task_comment', 'create');
    if (write && !canWrite) deny();
    const assertCurrent = async () => { if (actor.kind === 'session') await assertCoManagedSessionUnexpired(trx, actor); if (write) await assertCoManagedOperationalWrite(trx, actor.tenant); };
    await assertCurrent();
    const result = await work({ trx, actor, target, user, canWrite, assertCurrent });
    await assertCurrent(); return result;
  });
}
