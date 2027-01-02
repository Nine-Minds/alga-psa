'use server';
import { withAuth, checkMultiplePermissions, hasPermission } from '@alga-psa/auth';
import { createTenantKnex, tenantDb } from '@alga-psa/db';
import { resolveTicketDocumentGrants } from '@alga-psa/documents/lib/ticketDocumentGrants';
import { canWriteAttachmentTicket } from '@shared/lib/ticketCommentAttachments';

/** Withdraw only this actor's unclaimed drafts. Never delete a shared document. */
export const discardCommentAttachmentDrafts = withAuth(async (user, { tenant }, input: { ticketId: string; documentIds: string[] }) => {
  const { knex } = await createTenantKnex();
  const grants = await resolveTicketDocumentGrants(
    async (checks) => (await checkMultiplePermissions(user, checks)).map(({ granted }) => granted),
    'create',
  );
  if ((!grants.general && !grants.scoped) || !await hasPermission(user, 'ticket', 'update') ||
    !await canWriteAttachmentTicket(knex, tenant, user.user_id, input.ticketId)) {
    throw new Error('Permission denied: Cannot manage attachment drafts for this ticket');
  }
  const rows = await tenantDb(knex, tenant).table('ticket_comment_attachments')
    .where({ ticket_id: input.ticketId, created_by: user.user_id, state: 'draft' })
    .whereIn('document_id', input.documentIds).whereNull('comment_id')
    .update({ state: 'removed' }).returning('document_id');
  await tenantDb(knex, tenant).table('comment_attachment_drafts')
    .where({ entity_type: 'ticket', entity_id: input.ticketId, created_by: user.user_id, state: 'draft' })
    .whereNull('comment_id').whereIn('document_id', input.documentIds).update({ state: 'removed' });
  return { deletedDocumentIds: rows.map(row => row.document_id), failures: [] };
});
