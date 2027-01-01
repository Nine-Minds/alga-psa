import type { Knex } from 'knex';
import type { OpportunityCloseRefusal } from '@alga-psa/types';

export interface OpportunityCloseGateResult {
  ok: boolean;
  /** English, for logs and the API. */
  reason?: string;
  /** The same for screens to translate; without it they say only that a check refused. */
  refusal?: OpportunityCloseRefusal;
}

export interface OpportunityCloseGate {
  id: string;
  canClose(
    trx: Knex.Transaction,
    tenant: string,
    opportunityId: string,
  ): Promise<OpportunityCloseGateResult>;
}

/** A close gate refused the deal; `message` is the gate's reason. Distinguishes a refusal from a failure. */
export class OpportunityCloseRefusedError extends Error {
  constructor(message: string, public readonly refusal?: OpportunityCloseRefusal) {
    super(message);
    this.name = 'OpportunityCloseRefusedError';
  }
}

const closeGates = new Map<string, OpportunityCloseGate>();

export function registerOpportunityCloseGate(gate: OpportunityCloseGate): void {
  closeGates.set(gate.id, gate);
}

export async function runOpportunityCloseGates(
  trx: Knex.Transaction,
  tenant: string,
  opportunityId: string,
): Promise<void> {
  for (const gate of closeGates.values()) {
    const result = await gate.canClose(trx, tenant, opportunityId);
    if (!result.ok) {
      throw new OpportunityCloseRefusedError(result.reason || 'Opportunity cannot be closed', result.refusal);
    }
  }
}

let enterpriseGatesLoaded = false;

export async function ensureEnterpriseOpportunityCloseGatesRegistered(): Promise<void> {
  if (enterpriseGatesLoaded) return;
  const enterprise = await import('@enterprise/lib/opportunities/closeGateProvider');
  const gates = await enterprise.getEnterpriseOpportunityCloseGates();
  for (const gate of gates) registerOpportunityCloseGate(gate);
  enterpriseGatesLoaded = true;
}

/** Test-only reset for isolated registry behavior. */
export function resetOpportunityCloseGatesForTests(): void {
  closeGates.clear();
  enterpriseGatesLoaded = false;
}
