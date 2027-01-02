// Contract Expiration Report Definition
// Track upcoming contract expirations and renewal opportunities

import { ReportDefinition } from '../../core/types';
import { monthlyRevenueFrequency, monthlyRevenueJoins } from './monthlyRevenue';

export const contractExpirationReport: ReportDefinition = {
  id: 'contracts.expiration',
  name: 'Contract expiration report',
  description: 'Track upcoming contract assignment expirations and renewal opportunities independent of invoice service-period timing',
  category: 'billing',
  version: '1.0.0',

  dataResources: {
    client_contracts: ['billing', 'contracts'],
    contract_lines: ['billing', 'contracts'],
    contracts: ['billing', 'contracts'],
    clients: ['client'],
    client_billing_profiles: ['billing'],
  },
  permissions: {
    roles: ['admin', 'billing_manager', 'account_manager'],
    resources: ['billing.read', 'contracts.read']
  },

  metrics: [
    {
      id: 'expiring_contracts_count',
      name: 'Contracts expiring soon',
      description: 'Count of active client contract assignments expiring within 90 days',
      type: 'count',
      query: {
        table: 'client_contracts',
        aggregation: 'count',
        filters: [
          { field: 'tenant', operator: 'eq', value: '{{tenant}}' },
          { field: 'is_active', operator: 'eq', value: true },
          { field: "raw:COALESCE(start_date, CURRENT_DATE)", operator: 'lte', value: '{{today}}' },
          { field: 'end_date', operator: 'is_not_null', value: null },
          { field: 'end_date', operator: 'gte', value: '{{today}}' },
          { field: 'end_date', operator: 'lte', value: '{{in_90_days}}' }
        ]
      },
      formatting: {
        type: 'number',
        decimals: 0
      }
    },

    {
      id: 'critical_expiration_count',
      name: 'Contracts expiring in 30 days',
      description: 'Count of active client contract assignments expiring within the next 30 days (critical)',
      type: 'count',
      query: {
        table: 'client_contracts',
        aggregation: 'count',
        filters: [
          { field: 'tenant', operator: 'eq', value: '{{tenant}}' },
          { field: 'is_active', operator: 'eq', value: true },
          { field: "raw:COALESCE(start_date, CURRENT_DATE)", operator: 'lte', value: '{{today}}' },
          { field: 'end_date', operator: 'is_not_null', value: null },
          { field: 'end_date', operator: 'gte', value: '{{today}}' },
          { field: 'end_date', operator: 'lte', value: '{{in_30_days}}' }
        ]
      },
      formatting: {
        type: 'number',
        decimals: 0
      }
    },

    {
      id: 'expiring_contracts_revenue',
      name: 'Revenue at risk (expiring soon)',
      description: 'Total monthly value of contracts expiring within 90 days',
      type: 'sum',
      query: {
        table: 'client_contracts',
        joins: [
          {
            type: 'inner',
            table: 'contract_lines',
            on: [
              { left: 'client_contracts.contract_id', right: 'contract_lines.contract_id' },
              { left: 'client_contracts.tenant', right: 'contract_lines.tenant' }
            ]
          },
          ...monthlyRevenueJoins,
        ],
        fields: ['COALESCE(contract_lines.custom_rate, 0)'],
        monthlyRecurringFrequency: monthlyRevenueFrequency,
        aggregation: 'sum',
        filters: [
          { field: 'client_contracts.tenant', operator: 'eq', value: '{{tenant}}' },
          { field: 'client_contracts.is_active', operator: 'eq', value: true },
          { field: 'contract_lines.is_active', operator: 'eq', value: true },
          { field: "raw:COALESCE(client_contracts.start_date, CURRENT_DATE)", operator: 'lte', value: '{{today}}' },
          { field: 'client_contracts.end_date', operator: 'is_not_null', value: null },
          { field: 'client_contracts.end_date', operator: 'gte', value: '{{today}}' },
          { field: 'client_contracts.end_date', operator: 'lte', value: '{{in_90_days}}' }
        ]
      },
      formatting: {
        // Currency intentionally omitted; resolved to the tenant default at run
        // time by the ReportEngine (formatting.currency path, owned by WS1).
        type: 'currency',
        divisor: 100
      }
    },

    {
      id: 'expired_contracts_count',
      name: 'Expired contracts',
      description: 'Count of contracts that have already expired',
      type: 'count',
      query: {
        table: 'client_contracts',
        aggregation: 'count',
        filters: [
          { field: 'tenant', operator: 'eq', value: '{{tenant}}' },
          { field: "raw:COALESCE(start_date, CURRENT_DATE)", operator: 'lte', value: '{{today}}' },
          { field: 'end_date', operator: 'is_not_null', value: null },
          { field: 'end_date', operator: 'lt', value: '{{today}}' }
        ]
      },
      formatting: {
        type: 'number',
        decimals: 0
      }
    }
  ],

  caching: {
    ttl: 300, // 5 minutes
    key: 'contracts.expiration.{{tenant}}',
    invalidateOn: ['client_contracts.created', 'client_contracts.updated', 'client_contracts.deleted']
  }
};
