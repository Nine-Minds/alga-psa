/**
 * Type-level test (compiled by `tsc -p packages/documents`, which the Nx typecheck job runs; never executed).
 * Every write to `documents` / `document_folders` - typed model call, raw `knex('documents')`, or
 * `tenantDb().table('documents')` - must carry the complete `audienceColumns()` pair (updates: the pair or
 * neither column), and writing either column by hand, before or after the spread, must not compile.
 */
import type { Knex } from 'knex';
import { audienceColumns, visibilityAudienceColumns } from '@alga-psa/types';
import type { DocumentInsert, DocumentFolderInsert, DocumentContentAudience } from '@alga-psa/types';
import type { TenantDb } from '@alga-psa/db';

declare const knex: Knex;
declare const trx: Knex.Transaction;
declare const db: TenantDb;
declare const docRow: Omit<DocumentInsert, 'audience' | 'is_client_visible'>;
declare const folderRow: Omit<DocumentFolderInsert, 'audience' | 'is_client_visible'>;
declare const flag: boolean;
declare const aud: DocumentContentAudience;

export async function documentWriteAudienceTypeContract(): Promise<void> {
  // ---- DocumentInsert / DocumentFolderInsert values ----
  const okDoc: DocumentInsert = { ...docRow, ...audienceColumns('requester') };
  const okFolder: DocumentFolderInsert = { ...folderRow, ...visibilityAudienceColumns(flag) };
  // @ts-expect-error insert omits the pair
  const noPair: DocumentInsert = { ...docRow };
  // @ts-expect-error lone is_client_visible
  const loneVisible: DocumentInsert = { ...docRow, is_client_visible: true };
  // @ts-expect-error lone audience
  const loneAudience: DocumentInsert = { ...docRow, audience: aud };
  // @ts-expect-error is_client_visible written by hand after the spread
  const overrideVisible: DocumentInsert = { ...docRow, ...audienceColumns('requester'), is_client_visible: flag };
  // @ts-expect-error audience written by hand after the spread
  const overrideAudience: DocumentInsert = { ...docRow, ...audienceColumns('requester'), audience: aud };
  // @ts-expect-error a literal after the spread
  const overrideLiteral: DocumentInsert = { ...docRow, ...audienceColumns('requester'), is_client_visible: true };
  // @ts-expect-error a pair written by hand, no helper
  const handPair: DocumentInsert = { ...docRow, audience: 'requester', is_client_visible: true };
  void [okDoc, okFolder, noPair, loneVisible, loneAudience, overrideVisible, overrideAudience, overrideLiteral, handPair];

  // Reads still see plain values: the branded columns are assignable to boolean / DocumentContentAudience.
  const pair = audienceColumns('shared_it');
  const plainBool: boolean = pair.is_client_visible;
  const plainAudience: DocumentContentAudience = pair.audience;
  void [plainBool, plainAudience];

  // ---- raw knex('documents') ----
  await knex('documents').insert({ ...docRow, ...audienceColumns('requester') });
  await trx('documents').insert({ ...docRow, ...visibilityAudienceColumns(flag) });
  // @ts-expect-error raw insert omits the pair
  await knex('documents').insert({ ...docRow });
  // @ts-expect-error raw insert, lone is_client_visible
  await knex('documents').insert({ ...docRow, is_client_visible: true });
  // @ts-expect-error raw insert, lone audience
  await knex('documents').insert({ ...docRow, audience: aud });
  // @ts-expect-error raw insert, is_client_visible after the spread
  await knex('documents').insert({ ...docRow, ...audienceColumns('requester'), is_client_visible: flag });
  await trx('documents').where({ document_id: 'x' }).update({ document_name: 'no audience columns' });
  await trx('documents').where({ document_id: 'x' }).update({ document_name: 'pair', ...audienceColumns('shared_it') });
  // @ts-expect-error raw update, lone is_client_visible
  await trx('documents').where({ document_id: 'x' }).update({ is_client_visible: true });
  // @ts-expect-error raw update, lone audience
  await trx('documents').where({ document_id: 'x' }).update({ audience: 'requester' });
  // @ts-expect-error raw update, is_client_visible after the spread
  await trx('documents').where({ document_id: 'x' }).update({ ...audienceColumns('requester'), is_client_visible: flag });
  // Reads and filters on the columns are plain.
  await trx('documents').where({ is_client_visible: true, audience: 'requester' }).select('document_id');

  // ---- tenantDb().table('documents') ----
  await db.table('documents').insert({ ...docRow, ...audienceColumns('requester') });
  // @ts-expect-error tenantDb insert omits the pair
  await db.table('documents').insert({ ...docRow });
  // @ts-expect-error tenantDb insert, lone is_client_visible
  await db.table('documents').insert({ ...docRow, is_client_visible: true });
  // @ts-expect-error tenantDb insert, lone audience
  await db.table('documents').insert({ ...docRow, audience: aud });
  // @ts-expect-error tenantDb insert, is_client_visible after the spread
  await db.table('documents').insert({ ...docRow, ...audienceColumns('requester'), is_client_visible: flag });
  await db.table('documents').where({ document_id: 'x' }).update({ ...audienceColumns('organization_private') });
  // @ts-expect-error tenantDb update, lone is_client_visible
  await db.table('documents').where({ document_id: 'x' }).update({ is_client_visible: false });
  // @ts-expect-error tenantDb update, lone audience
  await db.table('documents').where({ document_id: 'x' }).update({ audience: 'shared_it' });
  // @ts-expect-error tenantDb update, is_client_visible after the spread
  await db.table('documents').where({ document_id: 'x' }).update({ ...audienceColumns('requester'), is_client_visible: flag });

  // ---- document_folders (raw and tenantDb) ----
  await knex('document_folders').insert({ ...folderRow, ...audienceColumns('requester') });
  // @ts-expect-error folder insert omits the pair
  await knex('document_folders').insert({ ...folderRow });
  // @ts-expect-error folder insert, lone is_client_visible
  await knex('document_folders').insert({ ...folderRow, is_client_visible: true });
  // @ts-expect-error folder insert, lone audience
  await knex('document_folders').insert({ ...folderRow, audience: aud });
  // @ts-expect-error folder insert, is_client_visible after the spread
  await knex('document_folders').insert({ ...folderRow, ...audienceColumns('requester'), is_client_visible: flag });
  await db.table('document_folders').insert({ ...folderRow, ...visibilityAudienceColumns(flag) });
  // @ts-expect-error tenantDb folder insert omits the pair
  await db.table('document_folders').insert({ ...folderRow });
  // @ts-expect-error tenantDb folder insert, lone is_client_visible
  await db.table('document_folders').insert({ ...folderRow, is_client_visible: true });
  // @ts-expect-error tenantDb folder insert, is_client_visible after the spread
  await db.table('document_folders').insert({ ...folderRow, ...audienceColumns('requester'), is_client_visible: flag });
  await knex('document_folders').where({ folder_id: 'x' }).update({ ...audienceColumns('shared_it') });
  // @ts-expect-error folder update, lone is_client_visible
  await knex('document_folders').where({ folder_id: 'x' }).update({ is_client_visible: true });
  // @ts-expect-error folder update, lone audience
  await db.table('document_folders').where({ folder_id: 'x' }).update({ audience: 'requester' });
  // @ts-expect-error folder update, is_client_visible after the spread
  await db.table('document_folders').where({ folder_id: 'x' }).update({ ...audienceColumns('requester'), is_client_visible: flag });
}
