import { registerTenantTables } from '@alga-psa/db';

// Their own modules query these without tenantDb, so the shared registry lacks them. Whoever
// exports, applies or checks a whole tenant imports this module for its effect.
registerTenantTables(Object.fromEntries(['vendor_bills', 'vendor_bill_lines', 'staging_containers', 'staging_container_members',
  'document_templates', 'document_template_assignments'].map(table => [table, { scope: 'tenant' as const }])));
