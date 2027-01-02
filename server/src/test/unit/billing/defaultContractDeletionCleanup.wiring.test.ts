import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const readRepo = (relativePath: string): string =>
  readFileSync(resolve(__dirname, '../../../../../', relativePath), 'utf8');

describe('default-contract client-delete cleanup parity wiring', () => {
  it('T012: package client delete path removes billing settings/cycles and client-contract assignment artifacts', () => {
    const source = readRepo('packages/clients/src/actions/clientActions.ts');

    expect(source).toContain("tenantScopedTable(trx, 'client_contracts', tenantId)");
    expect(source).toContain("tenantScopedTable(trx, 'client_billing_cycles', tenantId)");
    expect(source).toContain("tenantScopedTable(trx, 'client_billing_settings', tenantId)");
    expect(source).toContain("deleteEntityWithValidation('client', clientId");
  });

  it('T013: API client delete path invokes shared cleanup including default-contract assignment/header cleanup', () => {
    const source = readRepo('server/src/lib/api/services/ClientService.ts');

    expect(source).toContain("deleteEntityWithValidation('client', id, trx, context.tenant, removeClient, { reuseTransaction: true })");
    expect(source).toContain('await this.cleanupDefaultContractsForDeletedClient(trx, tenant, clientId);');
    expect(source).toContain('await this.cleanupClientNotesDocument(trx, tenantId, id);');
    expect(source).toContain('await cleanupEntraReferencesBeforeClientDelete(trx, tenantId, id);');
    expect(source).toContain("await this.deleteFromTenantTableIfExists(trx, tenant, 'client_billing_settings'");
    expect(source).toContain("await this.deleteFromTenantTableIfExists(trx, tenant, 'client_billing_cycles'");
    expect(source).toContain("await db.table('client_contracts')");
    expect(source).toContain('is_system_managed_default: true,');
  });

  it('all three client-delete paths release client-scoped checklist templates via the shared helper', () => {
    const call = 'await deactivateClientScopedChecklistTemplates(trx,';
    expect(readRepo('packages/clients/src/actions/clientActions.ts')).toContain(call);
    expect(readRepo('server/src/lib/api/services/ClientService.ts')).toContain(call);
    expect(readRepo('shared/workflow/runtime/actions/businessOperations/clients.ts')).toContain(call);
  });
});
