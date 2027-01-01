import type { IUser } from '@alga-psa/types';
import type { Knex } from 'knex';
import { checkMultiplePermissions, hasPermission } from '@alga-psa/auth';
import { createTenantKnex, tenantDb } from '@alga-psa/db';
import type { DocumentReadOptions } from '@shared/lib/documentAuthorization';
import { canReadCommentAttachment } from '@shared/lib/ticketCommentAttachments';
import { canReadTicket } from '@alga-psa/authorization/portal/ticketAccess.server';
import { assertAuthorizedAssociationTarget } from '@shared/lib/documentAssociationTargetAuthorization';

export { applyDocumentProductReadScope } from '@shared/lib/documentProductReadScope';

async function ticketDocumentGrants(user: IUser, action: 'read' | 'create') {
  const permissions = await checkMultiplePermissions(user, [
    { resource: 'document', action },
    { resource: 'ticket_attachment', action },
    { resource: 'ticket', action: action === 'read' ? 'read' : 'update' },
  ]);
  return { general: permissions[0].granted, scoped: permissions[1].granted && permissions[2].granted };
}

export async function canReadTicketDocuments(user: IUser, ticketId: string): Promise<boolean> {
  const grants = await ticketDocumentGrants(user, 'read');
  if (grants.general) return true;
  if (!grants.scoped) return false;
  const { knex } = await createTenantKnex(user.tenant);
  return canReadTicket(knex, user.tenant, user.user_id, ticketId);
}

export async function canReadDocument(user: IUser, identifier: string, options?: DocumentReadOptions): Promise<boolean> {
  const grants = await ticketDocumentGrants(user, 'read');
  const canReadProject = await hasPermission(user, 'project', 'read');
  if (grants.general) return true;
  if (!grants.scoped && !canReadProject) return false;
  const { knex } = await createTenantKnex(user.tenant);
  const db = tenantDb(knex, user.tenant);
  const document = await db.table('documents').where(builder => {
    builder.where('document_id', identifier).orWhere('file_id', identifier);
  }).first('document_id');
  if (!document) return false;
  if (grants.scoped) {
    const associations = await db.table('document_associations')
      .where({ document_id: document.document_id, entity_type: 'ticket' }).select('entity_id');
    for (const association of associations) {
      if (await canReadTicket(knex, user.tenant, user.user_id, association.entity_id)) return true;
    }
  }
  // A draft has not acquired a public association yet. Its existing visibility
  // and ownership checks still run in authorizeAndRedactDocuments afterward.
  if (grants.scoped) {
    const attachment = await db.table('ticket_comment_attachments')
      .where({ document_id: document.document_id }).first('ticket_id', 'state', 'created_by');
    if (attachment) {
      if (options?.allowServiceRequestCommentAttachments === true &&
          await canReadCommentAttachment(knex, user.tenant, user, document.document_id)) return true;
      if (attachment.state === 'draft' && attachment.created_by === user.user_id &&
          await canReadTicket(knex, user.tenant, user.user_id, attachment.ticket_id)) return true;
    }
  }

  // Project Task images use the scope-neutral draft registry. The association is
  // still checked against this user's project read grant, and an unpromoted
  // upload remains visible only to its creator.
  const projectDraft = await db.table('comment_attachment_drafts')
    .where({ document_id: document.document_id, entity_type: 'project_task' })
    .first('entity_id', 'created_by', 'state', 'expires_at', 'comment_id');
  if (!projectDraft || !canReadProject) return false;
  const taskQuery = db.table('project_tasks as pt');
  db.tenantJoin(taskQuery, 'project_phases as pp', 'pp.phase_id', 'pt.phase_id');
  const task = await taskQuery.where({ 'pt.task_id': projectDraft.entity_id })
    .select('pt.task_id', 'pp.project_id').first();
  if (!task) return false;
  if (projectDraft.state === 'draft') {
    return projectDraft.created_by === user.user_id && new Date(projectDraft.expires_at).getTime() > Date.now();
  }
  if (projectDraft.state !== 'attached' || !projectDraft.comment_id) return false;
  const comment = await db.table('project_task_comments')
    .where({ task_comment_id: projectDraft.comment_id, task_id: task.task_id })
    .whereNull('deleted_at').first('task_comment_id');
  return Boolean(comment);
}

export interface DocumentUploadTarget {
  commentAttachmentDraft?: boolean;
  ticketId?: string;
  clientId?: string;
  contactNameId?: string;
  assetId?: string;
  projectTaskId?: string;
  contractId?: string;
  opportunityId?: string;
  productId?: string;
  parentDocumentId?: string;
}

export function getDocumentUploadTargets(target: DocumentUploadTarget): Array<{ entityType: string; entityId: string }> {
  const targets = [
    { entityType: 'ticket', entityId: target.ticketId },
    { entityType: 'client', entityId: target.clientId },
    { entityType: 'contact', entityId: target.contactNameId },
    { entityType: 'asset', entityId: target.assetId },
    { entityType: 'project_task', entityId: target.projectTaskId },
    { entityType: 'contract', entityId: target.contractId },
    { entityType: 'opportunity', entityId: target.opportunityId },
    { entityType: 'product', entityId: target.productId },
    { entityType: 'document', entityId: target.parentDocumentId },
  ];
  return targets.filter((target): target is { entityType: string; entityId: string } => Boolean(target.entityId));
}

export async function areDocumentUploadTargetsAuthorized(
  trx: Knex.Transaction,
  tenant: string,
  user: IUser,
  target: DocumentUploadTarget,
): Promise<boolean> {
  for (const { entityType, entityId } of getDocumentUploadTargets(target)) {
    const options = entityType === 'ticket' && target.commentAttachmentDraft === true
      ? { ticketCommentDraft: true }
      : undefined;
    if (!await assertAuthorizedAssociationTarget(trx, tenant, user, entityType, entityId, 'update', options)) return false;
  }
  return true;
}

export async function canUploadDocument(user: IUser, target: DocumentUploadTarget): Promise<boolean> {
  const grants = await ticketDocumentGrants(user, 'create');
  const { knex } = await createTenantKnex(user.tenant);
  const targets = getDocumentUploadTargets(target);
  if (!grants.general && (!grants.scoped || !target.ticketId ||
    targets.some(({ entityType }) => entityType !== 'ticket'))) return false;
  if (targets.length === 0) return grants.general;

  if (target.parentDocumentId && !grants.general) return false;
  return knex.transaction((trx) => areDocumentUploadTargetsAuthorized(trx, user.tenant, user, target));
}
