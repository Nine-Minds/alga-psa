import { tenantDb } from '@alga-psa/db';
import { createProjectReadAuthorizer } from '@alga-psa/authorization/projectReadAuthorization';
import type { IUserWithRoles } from '@alga-psa/types';
import type { Knex } from 'knex';
import type { ContactRelatedWorkSummary } from './contactBentoActions';

// Candidate rows read before project authorization trims them to `limit`.
const PROJECT_CANDIDATE_CAP = 50;

/**
 * Most recently updated projects and quotes for the given contacts. Shared by
 * the contact bento (one contact) and the contact-group page (its members).
 * Projects are filtered to the ones `user` may read; callers remain
 * responsible for the contact permission check and for narrowing the ids.
 */
export async function queryContactRelatedWork(
  trx: Knex | Knex.Transaction,
  tenant: string,
  user: IUserWithRoles,
  contactIds: string[],
  limit = 3,
): Promise<ContactRelatedWorkSummary> {
  if (contactIds.length === 0) return { projects: [], quotes: [] };
  const db = tenantDb(trx, tenant);

  const [candidateProjects, quotes] = await Promise.all([
    db.table('projects as p')
      .leftJoin('statuses as s', function joinStatus() {
        this.on('s.status_id', '=', 'p.status').andOn('s.tenant', '=', 'p.tenant');
      })
      .whereIn('p.contact_name_id', contactIds)
      .select('p.project_id', 'p.project_name', 'p.project_number', 'p.client_id', 'p.assigned_to', 's.name as status_name')
      .orderBy('p.updated_at', 'desc')
      .limit(Math.max(limit, PROJECT_CANDIDATE_CAP)),
    db.table('quotes')
      .whereIn('contact_id', contactIds)
      .select('quote_id', 'quote_number', 'title', 'total_amount', 'status', 'currency_code')
      .orderBy('updated_at', 'desc')
      .limit(limit),
  ]);

  const authorizeProject = await createProjectReadAuthorizer(trx, tenant, user);
  const projects: any[] = [];
  for (const project of candidateProjects) {
    if (projects.length >= limit) break;
    if (await authorizeProject(project)) projects.push(project);
  }

  return {
    projects: projects.map((project: any) => ({
      project_id: project.project_id,
      project_name: project.project_name ?? null,
      project_number: project.project_number ?? null,
      status_name: project.status_name ?? null,
    })),
    quotes: quotes.map((quote: any) => ({
      quote_id: quote.quote_id,
      quote_number: quote.quote_number ?? null,
      title: quote.title ?? null,
      total_amount: quote.total_amount ?? null,
      status: quote.status ?? null,
      currency_code: quote.currency_code ?? null,
    })),
  };
}
