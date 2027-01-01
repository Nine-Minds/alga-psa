import { LAYOUT_CHOICES } from '@alga-psa/jobs/lib/migrations/layoutChoices';
import { describe, expect, it } from 'vitest';
import { AMP_BILLING_TABLES, workspaceFields, type AmpPackageRows } from '@alga-psa/migration-spec';
import { reconcileWorkspaceReferences } from '@alga-psa/jobs/lib/migrations/workspaceExport';
import { PROVIDER_LINKS } from '@alga-psa/jobs/lib/migrations/marketplaceRecords';
import { WORKSPACE_MAPPING } from '@/lib/migrations/workspaceMapping';

/**
 * A contract in an export has to be readable as a contract: the lines, their
 * service membership and the charges they produced all have to lead back to it.
 * This is the shape of the seeded-contract check (T068) that does not need a
 * live database: the rows below are what the mapping produces for one contract
 * with two lines plus a line template that belongs to no contract.
 */
function contractRows(): AmpPackageRows {
  const rows = {
    organizations: [{ package_record_id: 'org-1', name: 'Acme' }],
    services: [
      { package_record_id: 'svc-support', name: 'Support' },
      { package_record_id: 'svc-backup', name: 'Backup' },
    ],
    billing_contracts: [{ package_record_id: 'contract-1', name: 'Managed Services', active: true }],
    client_contracts: [
      { package_record_id: 'client-contract-1', contract_package_record_id: 'contract-1', organization_package_record_id: 'org-1' },
    ],
    contract_lines: [
      { package_record_id: 'line-support', contract_package_record_id: 'contract-1', name: 'Support block' },
      { package_record_id: 'line-backup', contract_package_record_id: 'contract-1', name: 'Backup per device' },
      // A reusable template: no contract owns it, and it must still travel.
      { package_record_id: 'line-template', contract_package_record_id: null, name: 'Template line' },
    ],
    contract_line_services: [
      { package_record_id: 'cls-1', contract_line_package_record_id: 'line-support', service_package_record_id: 'svc-support', quantity: 10, custom_rate_minor: 15000 },
      { package_record_id: 'cls-2', contract_line_package_record_id: 'line-backup', service_package_record_id: 'svc-backup', quantity: 4, custom_rate_minor: 2500 },
    ],
    contract_line_service_configs: [
      { package_record_id: 'clsc-1', contract_line_package_record_id: 'line-support', service_package_record_id: 'svc-support', configuration_kind: 'hourly', custom_rate: 150.0 },
      { package_record_id: 'clsc-2', contract_line_package_record_id: 'line-backup', service_package_record_id: 'svc-backup', configuration_kind: 'fixed' },
    ],
    invoices: [
      { package_record_id: 'invoice-1', organization_package_record_id: 'org-1', client_contract_package_record_id: 'client-contract-1', number: 'INV-1', currency_code: 'USD', total_minor: 160000 },
    ],
    invoice_charge_details: [
      { package_record_id: 'detail-1', charge_package_record_id: 'charge-1', configuration_package_record_id: 'clsc-1' },
      { package_record_id: 'detail-2', charge_package_record_id: 'charge-2', configuration_package_record_id: 'clsc-2' },
    ],
    invoice_charges: [
      { package_record_id: 'charge-1', invoice_package_record_id: 'invoice-1', description: 'Support', total_minor: 150000 },
      { package_record_id: 'charge-2', invoice_package_record_id: 'invoice-1', description: 'Backup', total_minor: 10000 },
    ],
  } as unknown as AmpPackageRows;
  return rows;
}

const exclusions: Array<{ reason: string; code?: string }> = [];
const exclude = (reason: string, _detail: string, note?: { code?: string }) => {
  exclusions.push({ reason, code: note?.code });
};

describe('a contract an export carries can be read back as a contract', () => {
  it('maps every billing field to a native column', () => {
    for (const entity of AMP_BILLING_TABLES) {
      const mapping = WORKSPACE_MAPPING[entity];
      expect(mapping, entity).toBeDefined();
      for (const field of Object.keys(workspaceFields(entity))) {
        // A chosen built-in layout shares the column of the tenant's own one.
        if (field === 'standard_layout_code' && LAYOUT_CHOICES[entity]) continue;
        // Not a column: names a built-in layout inside the signed content.
        if (field === 'snapshot_standard_layout_code') continue;
        // Not a column: the template line takes the identity of that contract line.
        if (field === 'shared_line_package_record_id') continue;
        // Not columns either: a rule keeps what it waits for in its metadata.
        if (Object.values<string>(PROVIDER_LINKS).includes(field)) continue;
        expect(mapping.columns, `${entity}.${field}`).toHaveProperty(field);
      }
    }
    expect(WORKSPACE_MAPPING.contract_lines.columns.contract_package_record_id).toBe('contract_id');
  });

  it('keeps each line pointing at its contract, and a template pointing at none', () => {
    const rows = contractRows();
    reconcileWorkspaceReferences(rows, exclude as never);

    const lines = rows.contract_lines!;
    expect(lines).toHaveLength(3);
    expect(lines.map(line => [line.package_record_id, line.contract_package_record_id])).toEqual([
      ['line-support', 'contract-1'],
      ['line-backup', 'contract-1'],
      ['line-template', null],
    ]);
  });

  it('adds up the charges of one contract through its lines', () => {
    const rows = contractRows();
    reconcileWorkspaceReferences(rows, exclude as never);

    const lineIds = new Set(
      rows.contract_lines!.filter(line => line.contract_package_record_id === 'contract-1').map(line => line.package_record_id)
    );
    const configIds = new Set(rows.contract_line_service_configs!.filter(config => lineIds.has(String(config.contract_line_package_record_id))).map(config => config.package_record_id));
    const chargeIds = new Set(rows.invoice_charge_details!.filter(detail => configIds.has(String(detail.configuration_package_record_id))).map(detail => detail.charge_package_record_id));
    const charged = rows
      .invoice_charges!.filter(charge => chargeIds.has(charge.package_record_id))
      .reduce((total, charge) => total + Number(charge.total_minor), 0);
    expect(charged).toBe(160000);
    // And the service membership of those lines, which is what the rate hangs on.
    expect(rows.contract_line_services!.map(row => [row.contract_line_package_record_id, row.custom_rate_minor])).toEqual([
      ['line-support', 15000],
      ['line-backup', 2500],
    ]);
  });

  // The edge is optional, so a line whose contract was withheld keeps travelling
  // with an empty contract rather than a reference to a record that is not there.
  it('empties the edge instead of dangling when the contract is not in the export', () => {
    const rows = contractRows();
    rows.billing_contracts = [];
    rows.client_contracts = [];
    reconcileWorkspaceReferences(rows, exclude as never);

    expect(rows.contract_lines!.map(line => line.contract_package_record_id)).toEqual([null, null, null]);
    expect(rows.contract_lines!).toHaveLength(3);
  });
});
