import { RequestLocalAuthorizationCache } from '@alga-psa/authorization/kernel';
import { createApiRecordReads } from '@alga-psa/authorization/rest/recordReads';
import { tenantDb } from '@alga-psa/db';
import { apiRecordsContent } from '@alga-psa/shared/lib/recordsExport/apiRecords';
import { recordsExportBatches, type RecordsExportDefinition } from '@alga-psa/shared/lib/recordsExport/definition';

/** `GET /api/v1/projects/export`: every project the caller may read, without the fields the caller may not. */
export const projectApiExport: RecordsExportDefinition = {
  source: 'api.projects',
  origin: 'api',
  resource: 'project',
  formats: ['csv', 'json'],
  parseParams: () => ({}),
  fileName: () => 'projects',
  async open({ trx, tenant, user, apiKeyId, format }) {
    const db = tenantDb(trx, tenant);
    const { projectApiResourceReads } = createApiRecordReads();
    const requestCache = new RequestLocalAuthorizationCache();
    const ids: string[] = await db.table('projects').orderBy('project_name').orderBy('project_id').pluck('project_id');

    return apiRecordsContent(format, recordsExportBatches(ids, async (batch) => {
      const query = db.table('projects');
      db.tenantJoin(query, 'clients', 'projects.client_id', 'clients.client_id', { type: 'left' });
      db.tenantJoin(query, 'contacts', 'projects.contact_name_id', 'contacts.contact_name_id', { type: 'left' });
      db.tenantJoin(query, 'users', 'projects.assigned_to', 'users.user_id', { type: 'left' });
      const records: Array<Record<string, any>> = await query
        .whereIn('projects.project_id', batch)
        .select(
          'projects.*', 'clients.client_name', 'contacts.full_name as contact_name',
          trx.raw(`CONCAT(users.first_name, ' ', users.last_name) as assigned_user_name`),
        )
        .orderBy('projects.project_name').orderBy('projects.project_id');
      return projectApiResourceReads({ knex: trx, tenant, user, apiKeyId, kind: 'project', requestCache, records });
    }));
  },
};
