import logger from '@alga-psa/core/logger';
import type { AccountingExternalChange } from '@alga-psa/types';
import { accountingProviderLabel } from '@shared/workflow/persistence/accountingExceptionScope';
import { SyncMappingLedger } from './syncMappingLedger';
import type { AccountingSyncCycleStats } from './accountingSync.types';
import type { SyncExceptionService } from './syncExceptions.types';
import { buildAccountingSettingsHref } from './syncExceptionService';

/**
 * Applies external Customer changes. Linkage is by id, so renames just
 * refresh the mapping's cached display name; a mapped customer that was
 * deleted/merged/made-inactive needs a human to re-link and becomes an
 * exception. Alga clients are never created from external customers.
 */

export interface CustomerApplierDeps {
  tenantId: string;
  targetRealm: string;
  adapterType?: string;
  organisationName?: string | null;
  ledger: SyncMappingLedger;
  exceptions: SyncExceptionService;
  stats: AccountingSyncCycleStats;
}

export async function applyExternalCustomerChange(
  deps: CustomerApplierDeps,
  change: AccountingExternalChange
): Promise<void> {
  const mapping = await deps.ledger.findByExternalId('client', change.externalId, deps.targetRealm);
  if (!mapping) {
    return; // Customers we never linked are none of our business.
  }

  const payload = change.payload as Record<string, any> | undefined;
  const inactive = payload?.Active === false;
  const adapterType = deps.adapterType ?? 'quickbooks_online';
  const providerLabel = accountingProviderLabel(adapterType);

  if (change.deleted || inactive) {
    const displayName = (mapping.metadata?.display_name as string | undefined) ?? null;
    const reason = change.deleted ? 'deleted' : 'inactive';
    const result = await deps.exceptions.createOrUpdate({
      type: 'accounting_sync_customer_unlinked',
      entityType: 'client',
      entityId: mapping.alga_entity_id,
      title: `Linked ${providerLabel} customer is no longer available`,
      context: {
        adapter_type: adapterType,
        provider_label: providerLabel,
        realm: deps.targetRealm,
        organisation_name: deps.organisationName ?? null,
        direction: 'inbound',
        occurred_at: change.updatedAt ?? new Date().toISOString(),
        summary_code: reason === 'deleted' ? 'customer_deleted' : 'customer_inactive',
        what_happened: `The ${providerLabel} customer${displayName ? ` (${displayName})` : ''} linked to this Alga client was marked ${reason} in ${providerLabel} (${providerLabel} Customer ID: ${change.externalId}).`,
        impact: `Future exports and payment sync for this client will fail until the customer mapping is updated.`,
        next_step: `Open Accounting settings and re-link the client to an active ${providerLabel} customer, or reactivate the customer in ${providerLabel}.`,
        alga_client_id: mapping.alga_entity_id,
        client_name: displayName,
        provider_customer_name: displayName,
        external_customer_id: change.externalId,
        display_name: displayName,
        reason,
        record_links: {
          client_href: `/msp/clients/${encodeURIComponent(mapping.alga_entity_id)}`,
          settings_href: buildAccountingSettingsHref(adapterType),
        }
      }
    });
    if (result.created) {
      deps.stats.exceptionsCreated += 1;
    }
    return;
  }

  const displayName = typeof payload?.DisplayName === 'string' ? payload.DisplayName : null;
  if (displayName && displayName !== mapping.metadata?.display_name) {
    await deps.ledger.update(mapping.id, {
      metadata: { ...(mapping.metadata ?? {}), display_name: displayName },
      touchSyncedAt: true
    });
    deps.stats.customersUpdated += 1;
    logger.debug('[accountingSync] Refreshed mapped customer display name', {
      tenantId: deps.tenantId,
      clientId: mapping.alga_entity_id,
      displayName
    });
  }
}
