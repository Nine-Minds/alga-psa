import type { TicketMaterialBillingMode } from '@alga-psa/types';

/**
 * The only ticket_materials.billing_mode that invoicing may pick up. Every path
 * that bills a ticket material (recurring engine, quick invoice, manual-invoice
 * validation, atomic claim) filters on this one constant, so 'non_billable' and
 * 'contract_covered' rows are ignored everywhere rather than in some places.
 * A billable row with a $0 rate is still billable; only the mode excludes.
 */
export const BILLABLE_TICKET_MATERIAL_MODE: TicketMaterialBillingMode = 'billable';
