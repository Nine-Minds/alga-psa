// Billing Overview Report Definition
// Provides core metrics for the billing dashboard overview tab

import { ReportDefinition } from '../../core/types';

export const billingOverviewReport: ReportDefinition = {
  id: 'billing.overview',
  name: 'Billing dashboard overview',
  description: 'Core metrics for the billing dashboard overview tab',
  category: 'billing',
  version: '1.0.0',
  
  dataResources: {
    contract_lines: ['billing', 'contracts'],
    clients: ['client'],
    client_contracts: ['billing', 'contracts'],
    contracts: ['billing', 'contracts'],
    invoices: ['billing'],
    service_catalog: [],
    credit_tracking: ['billing'],
    time_entries: ['time_entry'],
  },
  permissions: {
    roles: ['admin', 'billing_manager', 'account_manager'],
    resources: ['billing.read']
  },
  
  metrics: [
    {
      id: 'active_plans_count',
      name: 'Active contract lines',
      description: 'Count of currently active contract lines',
      type: 'count',
      query: {
        table: 'contract_lines',
        aggregation: 'count',
        filters: [
          { field: 'is_active', operator: 'eq', value: true },
          { field: 'tenant', operator: 'eq', value: '{{tenant}}' }
        ]
      },
      formatting: {
        type: 'number',
        decimals: 0
      }
    },
    
    {
      id: 'active_clients_count',
      name: 'Active billing clients',
      description: 'Count of clients with active contract lines',
      type: 'count',
      query: {
        table: 'clients',
        joins: [
          {
            type: 'inner',
            table: 'client_contracts',
            on: [
              { left: 'clients.client_id', right: 'client_contracts.client_id' },
              { left: 'clients.tenant', right: 'client_contracts.tenant' }
            ]
          },
          {
            type: 'inner',
            table: 'contracts',
            on: [
              { left: 'client_contracts.contract_id', right: 'contracts.contract_id' },
              { left: 'client_contracts.tenant', right: 'contracts.tenant' }
            ]
          },
          {
            type: 'inner',
            table: 'contract_lines',
            on: [
              { left: 'contracts.contract_id', right: 'contract_lines.contract_id' },
              { left: 'contracts.tenant', right: 'contract_lines.tenant' }
            ]
          }
        ],
        aggregation: 'count_distinct',
        fields: ['clients.client_id'],
        filters: [
          { field: 'client_contracts.is_active', operator: 'eq', value: true },
          { field: 'contract_lines.is_active', operator: 'eq', value: true },
          { field: 'clients.tenant', operator: 'eq', value: '{{tenant}}' }
        ]
      },
      formatting: {
        type: 'number',
        decimals: 0
      }
    },
    
    {
      id: 'monthly_revenue',
      name: 'Current month revenue',
      description: 'Total revenue for the current month',
      type: 'sum',
      query: {
        table: 'invoices',
        fields: ['total_amount'],
        aggregation: 'sum',
        filters: [
          { field: 'tenant', operator: 'eq', value: '{{tenant}}' },
          { field: 'status', operator: 'in', value: ['paid', 'completed'] },
          { field: 'invoice_date', operator: 'gte', value: '{{start_of_month}}' },
          { field: 'invoice_date', operator: 'lt', value: '{{end_of_month}}' }
        ]
      },
      formatting: {
        // Currency intentionally omitted; resolved to the tenant default at run
        // time by the ReportEngine (formatting.currency path, owned by WS1).
        type: 'currency',
        divisor: 100 // Convert from cents
      }
    },
    
    {
      id: 'active_services_count',
      name: 'Active services',
      description: 'Count of services in the service catalog',
      type: 'count',
      query: {
        table: 'service_catalog',
        aggregation: 'count',
        filters: [
          { field: 'tenant', operator: 'eq', value: '{{tenant}}' }
        ]
      },
      formatting: {
        type: 'number',
        decimals: 0
      }
    },
    
    {
      id: 'outstanding_amount',
      name: 'Outstanding invoices',
      description: 'Total amount of unpaid invoices',
      type: 'sum',
      query: {
        table: 'invoices',
        fields: ['total_amount - COALESCE(credit_applied, 0)'],
        aggregation: 'sum',
        filters: [
          { field: 'tenant', operator: 'eq', value: '{{tenant}}' },
          { field: 'status', operator: 'in', value: ['open', 'overdue', 'sent'] }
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
      id: 'total_credit_balance',
      name: 'Total credit balance',
      description: 'Sum of remaining, non-expired client credits',
      type: 'sum',
      query: {
        table: 'credit_tracking',
        fields: ['remaining_amount'],
        aggregation: 'sum',
        filters: [
          { field: 'tenant', operator: 'eq', value: '{{tenant}}' },
          { field: 'is_expired', operator: 'eq', value: false },
          { field: 'remaining_amount', operator: 'gt', value: 0 }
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
      id: 'pending_time_entries',
      name: 'Pending time entries',
      description: 'Count of time entries awaiting approval',
      type: 'count',
      query: {
        table: 'time_entries',
        aggregation: 'count',
        filters: [
          { field: 'tenant', operator: 'eq', value: '{{tenant}}' },
          { field: 'approval_status', operator: 'eq', value: 'SUBMITTED' }
        ]
      },
      formatting: {
        type: 'number',
        decimals: 0
      }
    },
    
    {
      id: 'monthly_billable_hours',
      name: 'Current month billable hours',
      description: 'Total billable hours for the current month',
      type: 'sum',
      query: {
        table: 'time_entries',
        fields: ['billable_duration'],
        aggregation: 'sum',
        filters: [
          { field: 'tenant', operator: 'eq', value: '{{tenant}}' },
          { field: 'billable', operator: 'eq', value: true },
          { field: 'start_time', operator: 'gte', value: '{{start_of_month}}' },
          { field: 'start_time', operator: 'lt', value: '{{end_of_month}}' }
        ]
      },
      formatting: {
        type: 'duration',
        unit: 'hours',
        decimals: 1
      }
    }
  ],
  
  caching: {
    ttl: 300, // 5 minutes
    key: 'billing.overview.{{tenant}}',
    invalidateOn: ['invoice.created', 'invoice.updated', 'contract_line.updated']
  }
};