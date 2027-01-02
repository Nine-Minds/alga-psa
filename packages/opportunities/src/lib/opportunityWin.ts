import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import type { IUser } from '@alga-psa/types';

export interface WinOpportunityOptions {
  convert_quote_id?: string;
  project_template_id?: string;
  project_name?: string;
  project_status_id?: string;
  project_start_date?: string;
}

/** Who is winning the deal. Needed only when the win creates a project. */
export interface OpportunityWinActor {
  user: IUser;
  apiKeyId?: string | null;
  /** The `project:create` grant as the calling surface decides it. */
  hasProjectCreatePermission: boolean;
}

interface LinkedAcceptedQuote {
  quote_id: string;
  status: string;
}

export interface OpportunityWinConversionDependencies {
  getOpportunityForProject(
    trx: Knex.Transaction,
    tenant: string,
    opportunityId: string,
  ): Promise<{ title: string; client_id: string } | null>;
  getLinkedQuote(
    trx: Knex.Transaction,
    tenant: string,
    opportunityId: string,
    quoteId: string,
  ): Promise<LinkedAcceptedQuote | null>;
  convertQuoteToDraftContract(
    trx: Knex.Transaction,
    tenant: string,
    quoteId: string,
    actorUserId: string,
  ): Promise<{ contract: { contract_id: string } }>;
  createProjectFromTemplate(
    trx: Knex.Transaction,
    tenant: string,
    templateId: string,
    projectData: {
      project_name: string;
      client_id: string;
      status_id?: string;
      start_date?: string;
    },
    actorUserId: string,
    authorization?: OpportunityWinActor & {
      /** What the caller chose, as opposed to what the win filled in. */
      chosen: { project_name?: string; status_id?: string; start_date?: string };
    },
  ): Promise<string>;
}

const defaultDependencies: OpportunityWinConversionDependencies = {
  async getOpportunityForProject(trx, tenant, opportunityId) {
    return tenantDb(trx, tenant).table('opportunities')
      .where({ opportunity_id: opportunityId })
      .select('title', 'client_id')
      .first();
  },
  async getLinkedQuote(trx, tenant, opportunityId, quoteId) {
    return tenantDb(trx, tenant).table('quotes')
      .where({ quote_id: quoteId, opportunity_id: opportunityId })
      .select('quote_id', 'status')
      .first();
  },
  async convertQuoteToDraftContract(trx, tenant, quoteId, actorUserId) {
    // Billing already depends on Opportunities for quote lifecycle hooks. Keep
    // this import lazy so module initialization does not create a hard cycle,
    // and keep the intentional runtime integration out of the Nx package graph.
    // nx-ignore-next-line
    const billing = await import('@alga-psa/billing/services');
    return billing.convertQuoteToDraftContract(trx, tenant, quoteId, actorUserId);
  },
  async createProjectFromTemplate(trx, tenant, templateId, projectData, _actorUserId, authorization) {
    // Fails closed: a project is never created for a caller nothing can be decided about.
    if (!authorization) throw new Error('Permission denied: project create required');
    const projects = await import('@alga-psa/projects/services');
    await projects.assertTemplateProjectCreateAllowed(trx, tenant, {
      user: authorization.user,
      apiKeyId: authorization.apiKeyId,
      hasCreatePermission: authorization.hasProjectCreatePermission,
      candidate: { client_id: projectData.client_id },
      chosen: authorization.chosen,
    });
    return projects.applyProjectTemplate(trx, tenant, templateId, projectData, authorization.user);
  },
};

export async function prepareOpportunityWinConversions(
  trx: Knex.Transaction,
  tenant: string,
  opportunityId: string,
  actorUserId: string,
  options: WinOpportunityOptions = {},
  dependencies: OpportunityWinConversionDependencies = defaultDependencies,
  actor?: OpportunityWinActor,
): Promise<{ converted_contract_id?: string; converted_project_id?: string }> {
  const patch: { converted_contract_id?: string; converted_project_id?: string } = {};

  if (options.convert_quote_id) {
    const quote = await dependencies.getLinkedQuote(
      trx,
      tenant,
      opportunityId,
      options.convert_quote_id,
    );
    if (!quote) throw new Error('Conversion quote must be linked to the opportunity');
    if (quote.status !== 'accepted') throw new Error('Conversion quote must be accepted');

    const result = await dependencies.convertQuoteToDraftContract(
      trx,
      tenant,
      quote.quote_id,
      actorUserId,
    );
    patch.converted_contract_id = result.contract.contract_id;
  }

  if (options.project_template_id) {
    const opportunity = await dependencies.getOpportunityForProject(trx, tenant, opportunityId);
    if (!opportunity) throw new Error('Opportunity not found');

    const projectName = options.project_name?.trim();
    // A name equal to the title is the default, not a choice.
    const chosen = {
      project_name: projectName === opportunity.title.trim() ? undefined : projectName,
      status_id: options.project_status_id,
      start_date: options.project_start_date,
    };
    patch.converted_project_id = await dependencies.createProjectFromTemplate(
      trx,
      tenant,
      options.project_template_id,
      {
        project_name: projectName || opportunity.title,
        client_id: opportunity.client_id,
        status_id: options.project_status_id,
        start_date: options.project_start_date,
      },
      actorUserId,
      ...(actor ? [{ ...actor, chosen }] as const : []),
    );
  }

  return patch;
}
