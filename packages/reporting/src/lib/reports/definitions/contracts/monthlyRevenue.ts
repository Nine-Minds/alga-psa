import type { JoinDefinition, QueryDefinition } from '../../core/types';

// Match contractMonthlyValue: client cadence uses the owning client's cycle, or
// that of the billing profile whose invoice carries the line;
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
  {
    type: 'left', table: 'client_billing_profiles as line_profile',
    on: [
      { left: 'contract_lines.billing_profile_id', right: 'line_profile.billing_profile_id' },
      { left: 'contract_lines.tenant', right: 'line_profile.tenant' },
    ],
  },
  {
    type: 'left', table: 'client_billing_profiles as contract_profile',
    on: [
      { left: 'client_contracts.billing_profile_id', right: 'contract_profile.billing_profile_id' },
      { left: 'client_contracts.tenant', right: 'contract_profile.tenant' },
    ],
  },
  {
    type: 'left', table: 'client_billing_profiles as default_profile',
    on: [
      { left: 'contracts.owner_client_id', right: 'default_profile.client_id' },
      { left: 'contracts.tenant', right: 'default_profile.tenant' },
      { left: 'default_profile.is_default', right: true },
    ],
  },
];

export const monthlyRevenueFrequency: QueryDefinition['monthlyRecurringFrequency'] = {
  cadenceOwnerField: 'contract_lines.cadence_owner',
  billingFrequencyField: 'contract_lines.billing_frequency',
  clientBillingCycleField: 'clients.billing_cycle',
  billingProfileAliases: {
    lineProfile: 'line_profile', contractProfile: 'contract_profile', defaultProfile: 'default_profile',
  },
};
