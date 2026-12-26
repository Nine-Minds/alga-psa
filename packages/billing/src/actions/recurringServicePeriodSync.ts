import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { getClientBillingCycleAnchor } from '@shared/billingClients/billingSchedule';
import {
  materializeContractCadenceServicePeriodsForContractLine,
} from './contractCadenceServicePeriodMaterialization';
import {
  regenerateClientCadenceServicePeriodsForScheduleChange,
  retireFutureClientCadenceRowsForLine,
} from '@alga-psa/shared/billingClients';
import {
  restoreContractLineServicePeriods,
  retirePeriodsOfInactiveLine,
  skipPeriodsWhileLineWasOff,
} from '@alga-psa/shared/billingClients/contractLineBillingRetirement';

type LiveContractLineCadenceRow = {
  contract_line_id: string;
  cadence_owner: 'client' | 'contract' | null;
  is_active: boolean;
  updated_at: Date | string | null;
  owner_client_id: string | null;
};

async function loadLiveContractLineCadenceRow(
  trx: Knex.Transaction,
  params: { tenant: string; contractLineId: string },
): Promise<LiveContractLineCadenceRow | null> {
  const db = tenantDb(trx, params.tenant);
  const query = db.table('contract_lines as cl');
  db.tenantJoin(query, 'contracts as ct', 'ct.contract_id', 'cl.contract_id', { type: 'left' });

  const row = await query
    .andWhere('cl.contract_line_id', params.contractLineId)
    .first(
      'cl.contract_line_id as contract_line_id',
      'cl.cadence_owner as cadence_owner',
      'cl.is_active as is_active',
      'cl.updated_at as updated_at',
      'ct.owner_client_id as owner_client_id',
    ) as LiveContractLineCadenceRow | undefined;

  if (!row) {
    return null;
  }

  return {
    contract_line_id: row.contract_line_id,
    cadence_owner: row.cadence_owner ?? 'client',
    is_active: row.is_active !== false,
    updated_at: row.updated_at,
    owner_client_id: row.owner_client_id ?? null,
  };
}

async function regenerateClientCadenceRowsForOwner(
  trx: Knex.Transaction,
  params: { tenant: string; clientId: string },
): Promise<void> {
  const schedule = await getClientBillingCycleAnchor(trx, params.tenant, params.clientId);
  await regenerateClientCadenceServicePeriodsForScheduleChange(trx, {
    tenant: params.tenant,
    clientId: params.clientId,
    billingCycle: schedule.billingCycle,
    anchor: schedule.anchor,
  });
}

export async function syncRecurringServicePeriodsForContractLine(
  trx: Knex.Transaction,
  params: {
    tenant: string;
    contractLineId: string;
    sourceRunPrefix: string;
  },
): Promise<void> {
  const line = await loadLiveContractLineCadenceRow(trx, {
    tenant: params.tenant,
    contractLineId: params.contractLineId,
  });

  if (!line) {
    return;
  }

  if (!line.is_active) {
    await retirePeriodsOfInactiveLine(trx, params.tenant, line);
    return;
  }

  const offSince = await restoreContractLineServicePeriods(trx, params.tenant, params.contractLineId);
  await rebuildActiveLineSchedule(trx, params, line);
  if (offSince) {
    await skipPeriodsWhileLineWasOff(trx, params.tenant, params.contractLineId, offSince);
  }
}

async function rebuildActiveLineSchedule(
  trx: Knex.Transaction,
  params: { tenant: string; contractLineId: string; sourceRunPrefix: string },
  line: LiveContractLineCadenceRow,
): Promise<void> {
  await materializeContractCadenceServicePeriodsForContractLine(trx, {
    tenant: params.tenant,
    contractLineId: params.contractLineId,
    sourceRunPrefix: params.sourceRunPrefix,
  });

  if (line.cadence_owner === 'client' && line.owner_client_id) {
    await regenerateClientCadenceRowsForOwner(trx, {
      tenant: params.tenant,
      clientId: line.owner_client_id,
    });
    return;
  }

  await retireFutureClientCadenceRowsForLine(trx, {
    tenant: params.tenant,
    contractLineId: params.contractLineId,
    retiredAt: new Date().toISOString(),
  });
}

export async function syncRecurringServicePeriodsForContract(
  trx: Knex.Transaction,
  params: {
    tenant: string;
    contractId: string;
    sourceRunPrefix: string;
  },
): Promise<void> {
  const lineIds = await tenantDb(trx, params.tenant).table('contract_lines')
    .where({ contract_id: params.contractId })
    .pluck('contract_line_id');

  for (const contractLineId of lineIds) {
    await syncRecurringServicePeriodsForContractLine(trx, {
      tenant: params.tenant,
      contractLineId,
      sourceRunPrefix: params.sourceRunPrefix,
    });
  }
}
