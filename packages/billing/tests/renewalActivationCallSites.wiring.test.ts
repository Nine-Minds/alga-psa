import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const read = (relativePath: string) => readFileSync(new URL(relativePath, import.meta.url), 'utf8');

const service = read('../src/services/renewalActivationService.ts');
// The refusals are db-free so the wizard's client-side error mapper can read them without
// pulling knex into the browser bundle.
const refusal = read('../src/services/renewalActivationRefusal.ts');
const billingClientsActions = read('../src/actions/billingClientsActions.ts');
const contractUpdate = read('../src/lib/contractUpdate.ts');
const wizardActions = read('../src/actions/contractWizardActions.ts');
const contractLineService = read('../../../server/src/lib/api/services/ContractLineService.ts');
const sharedContracts = read('../../../shared/billingClients/contracts.ts');
const sharedClientContracts = read('../../../shared/billingClients/clientContracts.ts');

/**
 * Every path a contract with `renewal_of_contract_id` can go from draft to active must run the
 * one shared completion, in the same transaction. The behaviour is covered by
 * renewalActivationCompletion.db.test.ts through the UI action and the header update; this
 * suite is the inventory, so a new activation path cannot be added without noticing.
 */
describe('renewal activation completion call sites', () => {
  it('runs the shared completion on the UI "Set to Active" assignment path', () => {
    expect(billingClientsActions).toContain("import { completeRenewalActivation, describeRenewalActivationRefusal } from '../services/renewalActivationService';");
    expect(billingClientsActions).toContain('await completeRenewalActivation(trx, tenant, {');
    expect(billingClientsActions).toContain('activatedContractId: activatedAssignment.contract_id,');
  });

  it('runs it on the REST assignment activation', () => {
    expect(contractLineService).toContain("import { completeRenewalActivation, RenewalActivationError } from '@alga-psa/billing/services/renewalActivationService';");
    expect(contractLineService).toContain('await completeRenewalActivation(trx, context.tenant, {');
    // A refusal is about the draft's dates: 422 on both REST paths, never a 500.
    expect(contractLineService.split('if (error instanceof RenewalActivationError) {').length - 1).toBe(2);
    expect(contractLineService).toContain('throw new UnprocessableEntityError(error.message);');
  });

  it('runs it inside the contract header update, with CONTRACT_UPDATED published after commit', () => {
    expect(contractUpdate).toContain('export async function applyContractHeaderUpdate(');
    expect(contractUpdate).toContain("if (currentContract.status === 'draft' && updated.status === 'active') {");
    expect(contractUpdate).toContain('await completeRenewalActivation(knex as Knex.Transaction, tenant, {');
    expect(contractUpdate).toContain('const applied = await withTransaction(knex, async (trx: Knex.Transaction) =>');
    expect(contractUpdate).toContain('await publishContractHeaderUpdated(tenant, applied, actorUserId);');
  });

  it('runs it when the wizard finalizes a resumed draft', () => {
    expect(wizardActions).toContain("import { completeRenewalActivation } from '../services/renewalActivationService';");
    expect(wizardActions).toContain('await completeRenewalActivation(trx, tenant, {');
    expect(wizardActions).toContain('activatedContractId: contractId,');
  });

  it('leaves no other shared writer able to take a draft contract to active', () => {
    // checkAndReactivateExpiredContract only moves an EXPIRED contract back to active, never a draft.
    expect(sharedContracts).toContain("if (contract.status !== 'expired') return;");
    // activateClientContractAssignment is reached only through the two call sites asserted above.
    expect(sharedClientContracts).toContain('export async function activateClientContractAssignment(');
    expect(sharedClientContracts).toContain('const needsHeaderActivation = contract.status === \'draft\' || contract.is_active === false;');
  });

  it('reports a refusal where the user acted, with a translation key', () => {
    // Each refusal carries its i18n key and params, and every action layer maps it.
    expect(refusal).toContain('export function describeRenewalActivationRefusal(');
    // No import at all, so nothing db-coupled can reach the browser through it.
    expect(refusal).not.toMatch(/^import /m);
    expect(service).toContain("'msp/contracts:errors.renewals.activation.startsBeforeSourceStart',");
    expect(service).toContain("'msp/contracts:errors.renewals.activation.sourceInvoicedPastBoundary',");
    expect(read('../src/actions/contractWizardActionErrors.ts'))
      .toContain("import { describeRenewalActivationRefusal } from '../services/renewalActivationRefusal';");
    for (const actions of [billingClientsActions, read('../src/actions/contractActions.ts'), read('../src/actions/contractWizardActionErrors.ts'), read('../src/actions/renewalsQueueActions.ts')]) {
      expect(actions).toContain('const activationRefusal = describeRenewalActivationRefusal(error);');
      expect(actions).toContain('return actionError(activationRefusal.message, activationRefusal.translationKey, activationRefusal.params);');
    }
  });

  it('scopes the expiring term to the client the successor belongs to', () => {
    // One contract can be assigned to several clients; renewing it for one must not truncate
    // or complete another client's term.
    expect(service).toContain('client_id: successorAssignment.client_id,');
    expect(service).toContain("first('client_contract_id', 'start_date', 'client_id')");
  });

  it('stops the expiring term selling a Prepaid Block for the term it handed over', () => {
    expect(service).toContain(".whereIn('trigger_kind', ['renewal', 'contract_start'])");
    expect(service).toContain("status: 'cancelled',");
  });

  it('keeps the completion idempotent and liberal to call', () => {
    expect(service).toContain("return { completed: false, reason: 'not_a_renewal' };");
    expect(service).toContain("reason: 'already_completed',");
    expect(service).toContain('await reownBlocksForRenewalActivation(trx, tenant, {');
    expect(service).toContain('await syncRecurringServicePeriodsForContract(trx, {');
    expect(service).toContain('const invoicedPastBoundary = await findInvoicedPeriodPastBoundary(trx, tenant, {');
    // Invoice-history boundaries (ledger and unlinked details) are exercised through
    // real activation in renewalActivationCompletion.db.test.ts.
    expect(service).toContain("status: 'completed',");
  });
});
