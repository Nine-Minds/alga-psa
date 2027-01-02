import logger from '@alga-psa/core/logger';
import type { AccountingSyncOperation, AccountingSyncCycleStats } from './accountingSync.types';
import type { SyncOperationsRepository } from './syncOperationsRepository';
import type { SyncExceptionService } from './syncExceptions.types';
import { buildAccountingSettingsHref } from './syncExceptionService';

export interface UnsupportedOperationGate {
  tenantId: string;
  adapterType: string;
  organisationName?: string | null;
  ops: Pick<SyncOperationsRepository, 'markFailedTerminal'>;
  exceptions: SyncExceptionService;
  stats: AccountingSyncCycleStats;
}

/**
 * Terminal outcome for an outbound operation an adapter cannot perform.
 *
 * The operation is not silently dropped and it is not retried forever: it is
 * marked `failed` (terminal) and an operator-visible exception is filed with
 * the reason and the adapter that refused it. This is the explicit
 * capability-gate path required for adapters such as Xero whose outbound
 * payment/credit/void writes are not implemented.
 */
export async function failUnsupportedOperations(
  gate: UnsupportedOperationGate,
  pending: AccountingSyncOperation[],
  params: {
    entityType: string;
    operationLabel: string;
    providerLabel: string;
  }
): Promise<void> {
  const message =
    `${params.providerLabel} does not support ${params.operationLabel} from Alga ` +
    `(adapter "${gate.adapterType}"). The operation was not sent to any provider.`;

  for (const op of pending) {
    await gate.ops.markFailedTerminal(gate.tenantId, op.op_id, message);
    gate.stats.opsFailed += 1;

    const result = await gate.exceptions.createOrUpdate({
      type: 'accounting_sync_export_error',
      entityType: params.entityType,
      entityId: op.alga_entity_id,
      title: `${params.operationLabel} is not supported by ${params.providerLabel}`,
      context: {
        reason: 'outbound_operation_unsupported',
        summary_code: 'outbound_operation_unsupported',
        adapter_type: gate.adapterType,
        provider_label: params.providerLabel,
        organisation_name: gate.organisationName ?? null,
        direction: 'outbound',
        occurred_at: new Date().toISOString(),
        what_happened: message,
        impact: 'No remote document was touched in the accounting provider.',
        next_step: `Perform the ${params.operationLabel} directly inside ${params.providerLabel}, then dismiss or complete this task.`,
        operation: op.operation,
        alga_entity_id: op.alga_entity_id,
        ...(params.entityType === 'invoice' ? { alga_invoice_id: op.alga_entity_id } : {}),
        ...(params.entityType === 'invoice_payment' ? { alga_payment_id: op.alga_entity_id } : {}),
        attempts: op.attempts + 1,
        message,
        details:
          `${message} No remote document was touched. This integration is export-only for now; ` +
          'perform the operation inside the accounting system, or remove the queued action.',
        realm: op.target_realm,
        record_links: {
          ...(params.entityType === 'invoice' ? { invoice_href: `/msp/invoices/${encodeURIComponent(op.alga_entity_id)}` } : {}),
          settings_href: buildAccountingSettingsHref(gate.adapterType),
        }
      }
    });
    if (result.created) {
      gate.stats.exceptionsCreated += 1;
    }
  }

  logger.info('[accountingSync] Gated unsupported outbound operations', {
    tenantId: gate.tenantId,
    adapterType: gate.adapterType,
    operation: params.operationLabel,
    count: pending.length
  });
}
