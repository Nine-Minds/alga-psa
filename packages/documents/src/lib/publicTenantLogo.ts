import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';

/** Public branding is the only document-file exemption from viewer authorization. */
export async function isPublicTenantLogoFile(
  knex: Knex | Knex.Transaction,
  tenant: string,
  fileId: string,
): Promise<boolean> {
  const db = tenantDb(knex, tenant);
  const document = await db.table('documents').where({ file_id: fileId }).first('document_id');
  if (!document) return false;
  const document_id = document.document_id;
  const logo = await db.table('document_associations')
    .where({ document_id, entity_type: 'tenant', is_entity_logo: true })
    .first('document_id');
  if (!logo) return false;

  const [attachment, draft, asset] = await Promise.all([
    db.table('ticket_comment_attachments').where({ document_id }).first('document_id'),
    db.table('comment_attachment_drafts').where({ document_id }).first('document_id'),
    db.table('document_associations').where({ document_id, entity_type: 'asset' }).first('document_id'),
  ]);
  return !attachment && !draft && !asset;
}
