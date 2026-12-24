import type { Knex } from 'knex';
import type { z } from 'zod';
import { tenantDb } from '@alga-psa/db';
import { SharedNumberingService } from '@alga-psa/shared/services/numberingService';
import type { IOpportunity } from '@alga-psa/types';
import { OpportunityModel } from '../models/opportunityModel';
import type { createOpportunitySchema } from '../schemas/opportunitySchemas';
import { buildOpportunityCreatedPayload } from './opportunityEventBuilders';
import { publishOpportunityEventAfterCommit } from './opportunityEvents';

/**
 * Create an open deal in the caller's transaction, with its event. Shared by the MSP action and
 * integrations; permission checks stay with the caller.
 */
export async function createOpportunityInTransaction(
  trx: Knex.Transaction,
  tenant: string,
  data: z.output<typeof createOpportunitySchema>,
  actorUserId: string,
): Promise<IOpportunity> {
  const client = await tenantDb(trx, tenant).table('clients').where({ client_id: data.client_id }).select('client_id', 'account_manager_id').first();
  if (!client) throw new Error('Client not found');
  if (data.contact_id) {
    const contact = await tenantDb(trx, tenant).table('contacts').where({ contact_name_id: data.contact_id, client_id: data.client_id }).first();
    if (!contact) throw new Error('Contact not found for client');
  }
  const now = new Date().toISOString();
  const ownerId = data.owner_id ?? client.account_manager_id ?? actorUserId;
  const created = await OpportunityModel.create(trx, tenant, {
    opportunity_number: await SharedNumberingService.getNextNumber('OPPORTUNITY', { knex: trx, tenant }),
    ...data,
    owner_id: ownerId,
    status: 'open', stage: 'identified', values_locked_by_quote: false,
    last_activity_at: now, loss_reason: null, loss_notes: null, lost_to: null,
    converted_contract_id: null, converted_project_id: null, won_at: null, lost_at: null,
    created_by: actorUserId, created_at: now, updated_at: now,
  } as Omit<IOpportunity, 'tenant' | 'opportunity_id'>);
  const payload = buildOpportunityCreatedPayload({ opportunityId: created.opportunity_id, clientId: created.client_id, ownerId: created.owner_id, stage: created.stage, createdAt: now });
  publishOpportunityEventAfterCommit(trx, tenant, 'OPPORTUNITY_CREATED', payload, `opportunity_created:${created.opportunity_id}`);
  return created;
}
