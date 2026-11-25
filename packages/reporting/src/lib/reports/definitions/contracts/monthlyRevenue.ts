import type { JoinDefinition, QueryDefinition } from '../../core/types';

// Match contractMonthlyValue: client cadence uses the owning client's cycle;
// contract cadence retains the authored frequency. Rate resolution stays here
// unchanged (custom_rate); pricing schedules and discounts are separate work.
export const monthlyRevenueJoins: JoinDefinition[] = [
  {
    type: 'inner', table: 'contracts',
    on: [
      { left: 'client_contracts.contract_id', right: 'contracts.contract_id' },
      { left: 'client_contracts.tenant', right: 'contracts.tenant' },
    ],
  },
  {
    type: 'left', table: 'clients',
    on: [
      { left: 'contracts.owner_client_id', right: 'clients.client_id' },
      { left: 'contracts.tenant', right: 'clients.tenant' },
    ],
  },
];

export const monthlyRevenueFrequency: QueryDefinition['monthlyRecurringFrequency'] = {
  cadenceOwnerField: 'contract_lines.cadence_owner',
  billingFrequencyField: 'contract_lines.billing_frequency',
  clientBillingCycleField: 'clients.billing_cycle',
};
