import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';

/**
 * Client-owned rows that carry a direct reference to a contact. Invoice copy
 * recipients are removed by the existing transactional cleanup in ContactModel.
 */
export const CONTACT_MOVE_DIRECT_REFERENCES = [
  ['tickets', 'contact_name_id', 'client_id'],
  ['interactions', 'contact_name_id', 'client_id'],
  ['projects', 'contact_name_id', 'client_id'],
  ['assets', 'contact_name_id', 'client_id'],
  ['clients', 'billing_contact_id', 'client_id'],
  ['client_billing_profiles', 'billing_contact_id', 'client_id'],
  ['appointment_requests', 'contact_id', 'client_id'],
  ['opportunities', 'contact_id', 'client_id'],
  ['quotes', 'contact_id', 'client_id'],
  ['recurring_ticket_definition_clients', 'contact_id', 'client_id'],
  ['rmm_organization_mappings', 'default_contact_id', 'client_id'],
  ['service_request_submissions', 'contact_id', 'client_id'],
  ['survey_invitations', 'contact_id', 'client_id'],
  ['survey_responses', 'contact_id', 'client_id'],
  ['co_managed_participation_evidence', 'actor_contact_id', 'client_id'],
  ['telephony_call_intents', 'contact_id', 'client_id'],
  ['telephony_call_ticket_claims', 'contact_id', 'client_id'],
  ['telephony_call_records', 'matched_contact_id', 'matched_client_id'],
  ['telephony_chat_records', 'matched_contact_id', 'matched_client_id'],
] as const;

export const CONTACT_MOVE_PARENT_REFERENCES = [
  ['comments', 'contact_id', 'tickets', 'ticket_id', 'client_id'],
  ['ticket_audit_logs', 'actor_contact_id', 'tickets', 'ticket_id', 'client_id'],
  ['billing_profile_contacts', 'contact_name_id', 'client_billing_profiles', 'billing_profile_id', 'client_id'],
  ['asset_assignments', 'contact_name_id', 'assets', 'asset_id', 'client_id'],
  ['asset_group_contacts', 'contact_name_id', 'asset_groups', 'group_id', 'client_id'],
  ['quote_access_links', 'contact_id', 'quotes', 'quote_id', 'client_id'],
  ['quote_decisions', 'contact_id', 'quotes', 'quote_id', 'client_id'],
  ['co_managed_seat_assignments', 'contact_id', 'co_managed_seat_arrangements', 'arrangement_id', 'client_id'],
] as const;

export async function assertContactCanChangeClient(
  trx: Knex.Transaction, tenant: string, contactId: string,
): Promise<void> {
  const db = tenantDb(trx, tenant);
  const refuse = () => {
    throw new Error('VALIDATION_ERROR: This contact is still referenced by client records. Remove those references before changing its client.');
  };

  for (const [table, contactColumn, ownerColumn] of CONTACT_MOVE_DIRECT_REFERENCES) {
    const reference = await db.table(table).where(contactColumn, contactId).whereNotNull(ownerColumn).first(contactColumn);
    if (reference) refuse();
  }
  for (const [table, contactColumn, parent, parentKey, ownerColumn] of CONTACT_MOVE_PARENT_REFERENCES) {
    const reference = db.table(`${table} as child`).where(`child.${contactColumn}`, contactId);
    db.tenantJoin(reference, `${parent} as parent`, `child.${parentKey}`, `parent.${parentKey}`);
    if (await reference.whereNotNull(`parent.${ownerColumn}`).first(`child.${contactColumn}`)) refuse();
  }

  const taskComments = db.table('project_task_comments as pc').where('pc.contact_id', contactId);
  db.tenantJoin(taskComments, 'project_tasks as pt', 'pc.task_id', 'pt.task_id');
  db.tenantJoin(taskComments, 'project_phases as pp', 'pt.phase_id', 'pp.phase_id');
  db.tenantJoin(taskComments, 'projects as pj', 'pp.project_id', 'pj.project_id');
  if (await taskComments.whereNotNull('pj.client_id').first('pc.task_comment_id')) refuse();

  const contractSignatures = db.table('acceptance_requests as ar').where('ar.contact_id', contactId)
    .where('ar.subject_kind', 'contract');
  db.tenantJoin(contractSignatures, 'contracts as c', 'ar.subject_id', 'c.contract_id');
  if (await contractSignatures.whereNotNull('c.owner_client_id').first('ar.request_id')) refuse();

  const checkouts = db.table('checkouts').where({ holder_kind: 'contact', holder_id: contactId }).whereNotNull('client_id');
  if (await checkouts.first('checkout_id')) refuse();

  // Uploaded avatars belong to the person. Ordinary associated documents
  // inherit the contact's client, including client-visible documents.
  const documents = db.table('document_associations').where({ entity_type: 'contact', entity_id: contactId })
    .whereRaw('COALESCE(is_entity_logo, false) = false');
  if (await documents.first('document_id')) refuse();

  // Client default ticket contacts are stored in properties, without a foreign key.
  const client = await db.table('clients').whereRaw("properties->>'primary_contact_id' = ?", [contactId]).first('client_id');
  if (client) refuse();
}
