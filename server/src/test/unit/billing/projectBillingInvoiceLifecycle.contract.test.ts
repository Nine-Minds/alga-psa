import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const invoiceGeneration = readFileSync(
  new URL(
    "../../../../../packages/billing/src/actions/invoiceGeneration.ts",
    import.meta.url,
  ),
  "utf8",
);
const projectScheduleChargePersistence = readFileSync(
  new URL(
    "../../../../../packages/billing/src/services/projectScheduleChargePersistence.ts",
    import.meta.url,
  ),
  "utf8",
);
const invoiceModification = readFileSync(
  new URL(
    "../../../../../packages/billing/src/actions/invoiceModification.ts",
    import.meta.url,
  ),
  "utf8",
);
const creditApplicationService = readFileSync(
  new URL(
    "../../../../../packages/billing/src/services/creditApplicationService.ts",
    import.meta.url,
  ),
  "utf8",
);

function section(
  source: string,
  startMarker: string,
  endMarker: string,
): string {
  const start = source.indexOf(startMarker);
  const end = source.indexOf(endMarker, start);
  expect(start).toBeGreaterThanOrEqual(0);
  expect(end).toBeGreaterThan(start);
  return source.slice(start, end);
}

describe("project invoice lifecycle contracts", () => {
  it("T012: standalone generation stamps project_id and persists charge + optimistic entry transition together", () => {
    const action = section(
      invoiceGeneration,
      "export const generateProjectInvoice",
      "export const getSeparateProjectProductInvoiceReview",
    );
    // The auth wrapper is intentionally thin; the invoice header is assembled
    // in the transactional implementation.
    const invoiceCreate = invoiceGeneration.slice(
      invoiceGeneration.indexOf(
        "export async function createInvoiceFromBillingResultImpl",
      ),
    );
    const schedulePersistence = section(
      projectScheduleChargePersistence,
      "async function persistProjectScheduleCharges",
      "async function ensureProjectScheduleExportServices",
    );

    expect(action).toContain("project.invoice_mode !== 'standalone'");
    expect(action).toContain(
      "billingEngine.calculateProjectBilling(projectId, entryIds)",
    );
    expect(action).toContain("{ projectId },");
    expect(invoiceCreate).toContain(
      "...(options.projectId ? { project_id: options.projectId } : {})",
    );
    // The charge set is narrowed to the cycle's billing profile first, so the
    // split reads from `scopedCharges` rather than the raw billing result.
    expect(invoiceCreate).toContain(
      "const projectScheduleCharges = scopedCharges.filter(isProjectScheduleCharge);",
    );
    expect(invoiceCreate).toContain("await persistProjectScheduleCharges(");
    expect(invoiceCreate).toContain("trx,");
    expect(schedulePersistence).toContain("table('invoice_charges').insert");
    expect(schedulePersistence).toContain("projectCharge.schedule_entry_id,");
    expect(schedulePersistence).toContain("'approved',");
    expect(schedulePersistence).toContain("'invoiced',");
    expect(schedulePersistence).toContain("invoice_id: invoiceId");
    expect(schedulePersistence).toContain("invoice_charge_id: itemId");
    expect(schedulePersistence).toContain("trx,");
  });

  it("marks only the exact material rows represented by generated product charges", () => {
    const materialPersistence = section(
      invoiceGeneration,
      "// Mark ticket/project materials in this billing window as billed by this invoice.",
      "// One shared evaluator owns configured automatic discounts.",
    );

    expect(materialPersistence).toContain(
      "charge.material_source_type === 'project'",
    );
    expect(materialPersistence).toContain(
      "charge.material_source_type === 'ticket'",
    );
    expect(materialPersistence).toContain(
      ".whereIn('project_material_id', uniqueProjectMaterialIds)",
    );
    expect(materialPersistence).toContain(
      "await claimTicketChargeSources(",
    );
    expect(materialPersistence).toContain(
      "sourceUpdatedAt: charge.material_source_updated_at",
    );
    expect(materialPersistence).toContain("claimedIds.size !== claims.length");
    expect(materialPersistence).not.toContain("for (const charge of materialCharges.filter((charge) => charge.material_source_type === 'ticket')");
    expect(materialPersistence).toContain(
      "updatedCount !== uniqueProjectMaterialIds.length",
    );
    expect(materialPersistence).not.toContain(".andWhere('currency_code'");
  });

  it("T019: finalization issues project-earmarked deposit credit and application prefers the matching project", () => {
    const issueCredit = section(
      invoiceModification,
      "async function issueProjectDepositCreditsForInvoice",
      "async function rollbackProjectDepositCreditsForInvoice",
    );
    const finalize = section(
      invoiceModification,
      "export const finalizeInvoice",
      "export const unfinalizeInvoice",
    );

    expect(issueCredit).toContain("'config.deposit_treatment': 'credit'");
    expect(issueCredit).toContain("type: 'credit_issuance'");
    expect(issueCredit).toContain(
      "project_billing_credit_kind: 'project_deposit'",
    );
    expect(issueCredit).toContain("project_id: projectId");
    expect(issueCredit).toContain(
      "tenantScopedTable(trx, tenant, 'credit_tracking').insert",
    );
    expect(finalize).toContain("issueProjectDepositCreditsForInvoice(");

    expect(creditApplicationService).toContain("const projectDepositKind = 'project_deposit';");
    expect(creditApplicationService).toContain(
      "parsed.project_billing_credit_kind === projectDepositKind ? parsed.project_id ?? null : null",
    );
    expect(creditApplicationService).toContain(
      "getDepositProjectId(transaction.metadata)",
    );
    expect(creditApplicationService).toContain(
      ".filter(({ projectId }) => !projectId || projectId === invoiceProjectId)",
    );
    expect(creditApplicationService).toContain(
      "left.projectId === invoiceProjectId ? 0 : 1",
    );
  });

  it("T023: unfinalize preserves project linkage and caps while hard delete releases them exactly once", () => {
    const rollback = section(
      invoiceModification,
      "async function releaseProjectBillingForDeletedInvoice",
      "type ProjectDepositCreditEvent",
    );
    // updateInvoiceManualItems is now an exported wrapper around the authed
    // implementation, so the authed const is what follows unfinalizeInvoice.
    const unfinalize = section(
      invoiceModification,
      "export const unfinalizeInvoice",
      "const updateInvoiceManualItemsWithAuth = withAuth(",
    );
    // Hard delete logic lives in the auth-free shared engine; the UI action
    // (hardDeleteInvoice) is a thin wrapper that delegates to it.
    const deleteEngine = section(
      invoiceModification,
      "export async function deleteInvoiceWithKnex",
      "export const hardDeleteInvoice",
    );
    const hardDeleteAction = invoiceModification.slice(
      invoiceModification.indexOf("export const hardDeleteInvoice"),
    );

    expect(rollback).toContain(
      ".where({ invoice_id: invoiceId, status: 'invoiced' })",
    );
    expect(rollback).toContain("'invoiced',");
    expect(rollback).toContain("'approved',");
    expect(rollback).toContain("invoice_id: null");
    expect(rollback).toContain("invoice_charge_id: null");
    expect(rollback).toContain(
      "metadata.project_billing_cap_rolled_back === true",
    );
    expect(rollback).toContain(
      "ProjectBillingCapUsage.getForUpdate(delta.configId, trx)",
    );
    expect(rollback).toContain(
      "{ billed: -billedRollback, writtenDown: -writtenDownRollback }",
    );
    expect(rollback).toContain("project_billing_cap_rolled_back: true");
    expect(invoiceModification).toContain(
      "for (const tableName of ['project_materials', 'ticket_materials', 'ticket_fixed_fee_services'])",
    );
    expect(invoiceModification).toContain(
      ".where({ billed_invoice_id: invoiceId, is_billed: true })",
    );
    expect(invoiceModification).toContain("billed_invoice_id: null");
    expect(invoiceModification).toContain("billed_at: null");
    expect(unfinalize).not.toContain("releaseProjectBillingForDeletedInvoice");
    expect(unfinalize).not.toContain("releaseMaterialsForDeletedInvoice");
    expect(deleteEngine).toContain(
      "await releaseProjectBillingForDeletedInvoice(trx, tenant, invoiceId);",
    );
    expect(deleteEngine).toContain(
      "await releaseMaterialsForDeletedInvoice(trx, tenant, invoiceId);",
    );
    expect(hardDeleteAction).toContain("deleteInvoiceWithKnex(");
  });
});
