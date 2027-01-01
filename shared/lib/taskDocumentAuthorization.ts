import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { DEFAULT_CLIENT_PORTAL_CONFIG, isClientUserType, type IDocument, type IUser, type IUserWithRoles } from '@alga-psa/types';
import { canReadTicket } from '@alga-psa/authorization/portal/ticketAccess.server';
import { hasPermission } from '@alga-psa/authorization/rbac';
import { createProjectReadDecider } from '@alga-psa/authorization/projectReadAuthorization';
import { getClientContactVisibilityContext } from '@alga-psa/authorization/portal/visibility.server';
import { projectMatchesVisibility } from '@alga-psa/authorization/portal/visibility';
import { isRecordFieldReadable, PROJECT_TASK_RECORD_SOURCE } from '@alga-psa/authorization/recordProjectionDescriptors';

type TaskLink = { document_id: string; entity_id: string; entity_type: string };

/** Parent links narrow document access; a copied image needs a readable destination. */
export async function deniedTaskDocuments(
  trx: Knex.Transaction, tenant: string, user: IUser, documents: IDocument[],
  associationOverrides?: Map<string, TaskLink[]>,
  verifiedRecipientLifecycleAccess?: (documentId: string) => Promise<boolean>,
  readableTicketIds?: Set<string>,
  canReadLinkedCommentAttachment?: (documentId: string, ticketId: string) => Promise<boolean>,
): Promise<Set<string>> {
  const db = tenantDb(trx, tenant);
  const parentLinks: TaskLink[] = associationOverrides
    ? documents.flatMap(doc => associationOverrides.get(doc.document_id) ?? []).filter(link => ['project_task', 'ticket'].includes(link.entity_type))
    : await db.table('document_associations').whereIn('entity_type', ['project_task', 'ticket'])
      .whereIn('document_id', documents.map(doc => doc.document_id)).select('document_id', 'entity_id', 'entity_type');
  const links = parentLinks.filter(link => link.entity_type === 'project_task');
  const ticketLinks = parentLinks.filter(link => link.entity_type === 'ticket');
  const templateImages = await db.table('project_template_task_images')
    .whereIn('document_id', documents.map(doc => doc.document_id)).select('document_id');
  const denied = new Set([...parentLinks, ...templateImages].map(link => link.document_id));
  if (!denied.size) return denied;
  // Mailbox recipients can read a specific comment attachment without a user
  // account. Its verified lifecycle grant substitutes for ticket access only;
  // promoted task/template images still require destination authorization.
  if (verifiedRecipientLifecycleAccess) {
    const destinationImages = new Set([...links, ...templateImages].map(link => link.document_id));
    for (const documentId of new Set(ticketLinks.map(link => link.document_id))) {
      if (!destinationImages.has(documentId) && await verifiedRecipientLifecycleAccess(documentId)) {
        denied.delete(documentId);
      }
    }
  }
  // Ticket-only images still need parent access after handoff releases comment
  // ownership. Document policy applies independently of this restriction.
  if (ticketLinks.length && await hasPermission({ ...user, tenant }, 'ticket', 'read', trx)) {
    for (const ticketId of new Set(ticketLinks.map(link => link.entity_id))) {
      if (await canReadTicket(trx, tenant, user.user_id, ticketId)) {
        readableTicketIds?.add(ticketId);
        for (const link of ticketLinks.filter(link => link.entity_id === ticketId)) denied.delete(link.document_id);
      }
    }
    if (canReadLinkedCommentAttachment) {
      const destinationImages = new Set([...links, ...templateImages].map(link => link.document_id));
      for (const link of ticketLinks) {
        if (denied.has(link.document_id) && !destinationImages.has(link.document_id) &&
            await canReadLinkedCommentAttachment(link.document_id, link.entity_id)) {
          denied.delete(link.document_id);
        }
      }
    }
  }
  if (!denied.size || !await hasPermission({ ...user, tenant }, 'project', 'read', trx)) return denied;
  const client = isClientUserType(user.user_type);
  // Template ownership survives deletion of its source task. Template readers
  // use the established project:read contract; portal users cannot read templates.
  if (!client) for (const image of templateImages) denied.delete(image.document_id);
  if (!links.length || (client && !user.contact_id)) return denied;
  const visibility = client ? await getClientContactVisibilityContext(trx, tenant, user.contact_id!) : null;
  const decide = client ? null : await createProjectReadDecider(trx, tenant, user as IUserWithRoles);
  const tasks = await db.table('project_tasks as pt')
    .modify(query => {
      db.tenantJoin(query, 'project_phases as pp', 'pt.phase_id', 'pp.phase_id');
      db.tenantJoin(query, 'projects as p', 'pp.project_id', 'p.project_id');
      db.tenantJoin(query, 'project_status_mappings as psm', 'pt.project_status_mapping_id', 'psm.project_status_mapping_id', { type: 'left' });
    })
    .whereIn('pt.task_id', [...new Set(links.map(link => link.entity_id))])
    .select('pt.task_id', 'pt.description', 'pt.description_rich_text', 'p.project_id', 'p.client_id',
      'p.assigned_to', 'p.contact_name_id', 'p.is_inactive', 'p.client_portal_config', 'psm.is_visible');
  for (const task of tasks) {
    const config = task.client_portal_config ?? DEFAULT_CLIENT_PORTAL_CONFIG;
    if (client && (task.is_inactive !== false || task.is_visible !== true || !config.show_tasks ||
        !projectMatchesVisibility({ clientId: task.client_id, contactId: task.contact_name_id }, visibility))) continue;
    const decision = decide ? await decide(task) : null;
    if (decision && !decision.allowed) continue;
    for (const link of links.filter(link => link.entity_id === task.task_id)) {
      const doc = documents.find(doc => doc.document_id === link.document_id)!;
      const inline = [doc.document_id, doc.file_id].filter(Boolean).some(id =>
        task.description?.toLowerCase().includes(id!.toLowerCase()) || task.description_rich_text?.toLowerCase().includes(id!.toLowerCase()));
      // Ordinary task attachments keep their existing field policy. Inline images
      // must also respect the field that exposes them in the parent task.
      if (inline && (client ? !config.visible_task_fields?.includes('description') :
        ['description', 'description_rich_text'].some(field =>
          !isRecordFieldReadable(decision?.redactedFields ?? [], PROJECT_TASK_RECORD_SOURCE, field)))) continue;
      denied.delete(link.document_id);
    }
  }
  return denied;
}
