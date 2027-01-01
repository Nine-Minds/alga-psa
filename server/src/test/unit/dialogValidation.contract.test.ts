import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');

// Read the JSX attributes, so a check left only in a toast or a body alert cannot pass.
function elements(component: string, name: string) {
  const path = resolve(root, component + '.tsx');
  const source = ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest, true);
  const matches: Record<string, string>[] = [];
  function visit(node: ts.Node) {
    if ((ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) && node.tagName.getText() === name) {
      const attributes: Record<string, string> = {};
      for (const prop of node.attributes.properties) {
        if (ts.isJsxAttribute(prop)) attributes[prop.name.getText()] = prop.initializer?.getText() ?? 'true';
      }
      matches.push(attributes);
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return matches;
}

describe('Dialog validation contracts', () => {
  it.each([
    'packages/clients/src/components/clients/ClientLocations',
    'packages/projects/src/components/DuplicateTaskDialog',
    'ee/server/src/components/credentials/EntityCredentialsSection',
  ])('%s keeps ordinary width when setting a height', component => {
    const [dialog] = elements(component, 'Dialog');
    expect(dialog.width).toBe('"ordinary"');
  });

  it.each([
    ['server/src/components/settings/general/ChecklistTemplatesSettings', 'dialogError'],
    ['ee/server/src/components/credentials/CredentialLinkDialog', 'error'],
    ['ee/server/src/components/credentials/CredentialRestrictDialog', 'error'],
    ['ee/server/src/workflows/createFromTicket/CreateWorkflowFromTicketDialog', 'error'],
    ['ee/packages/workflows/src/components/automation-hub/WorkflowScheduleDialog', 'submitError'],
    ['ee/packages/workflows/src/components/automation-hub/EventsCatalogV2', 'submitError'],
    ['packages/assets/src/components/settings/AssetNumberingSettings', 'editorError'],
    ['packages/billing/src/components/billing-dashboard/invoicing/InvoicePaymentsDialog', 'error'],
    ['packages/client-portal/src/components/appointments/RequestAppointmentModal', 'error'],
    ['packages/client-portal/src/components/assets/ClientEquipmentPage', 'dialogError'],
    ['ee/server/src/components/licensing/LicensePurchaseForm', 'error'],
    ['ee/server/src/components/settings/integrations/salesbuildr/SalesbuildrOpportunityConflictDialog', 'error'],
    ['ee/server/src/components/settings/integrations/salesbuildr/SalesbuildrMappingManager', 'error'],
    ['packages/integrations/src/components/settings/integrations/MicrosoftProfileFormDialog', 'formError'],
    ['packages/inventory/src/components/rma/NewWarrantyClaimDialog', 'error'],
    ['packages/projects/src/components/ProjectMaterialsDrawer', 'addError'],
    ['packages/projects/src/components/SendStatusUpdateDialog', 'error'],
    ['packages/projects/src/components/TaskForm', 'editError'],
    ['packages/projects/src/components/project-templates/TemplateTaskForm', 'error'],
    ['packages/projects/src/components/staging/BoxFormDialog', 'error'],
    ['packages/scheduling/src/components/settings/time-entry/TimePeriodForm', 'error'],
    ['packages/tickets/src/components/ticket/conversation/TicketConversationShareDialog', 'error'],
    ['packages/notifications/src/components/settings/ApplyEmailBrandingDialog', 'error'],
    ['packages/inventory/src/components/ImportOpeningBalances', 'run.error'],
    ['packages/scheduling/src/components/schedule/sharing/ShareCalendarDialog', 'error'],
  ])('%s passes its failure to the shared summary', (component, error) => {
    expect(elements(component, 'Form').some(form => form.onSubmit && form.error?.includes(error))).toBe(true);
  });

  it.each([
    ['server/src/components/settings/general/ChecklistTemplatesSettings', ['newItemName.trim()']],
    ['packages/inventory/src/components/StockUnitsManager', ['restockQuantity', 'restockFee', 'restockClientId']],
    ['packages/inventory/src/components/VendorBillsManager', ['form.vendor_id']],
    ['packages/inventory/src/components/SalesOrderDetail', ['selectedUnits.size', 'Number.isInteger', 'remainingOf(fulfillLine)', 'serialRows.some', 'createPoVendorId']],
    ['packages/inventory/src/components/rma/RmaWarrantyPanel', ['form.vendor_id', 'form.carrier', 'form.tracking_number', 'form.replacement_serial_number', 'form.reason', 'form[key]']],
    ['packages/projects/src/components/ProjectMaterialsDrawer', ['selectedProductId', 'selectedPrice', 'quantity < 1', 'selectedUnitId']],
    ['packages/integrations/src/components/settings/integrations/MicrosoftProfileFormDialog', ['displayNameError', 'clientIdError', 'tenantIdError', 'clientSecretError']],
    ['packages/inventory/src/components/PoLandedCostDialog', ['Number(form.amount)']],
    ['packages/notifications/src/components/settings/ApplyEmailBrandingDialog', ['languages.length', 'selectedRows']],
    ['packages/documents/src/components/kb/KBImportDialog', ['files.length']],
    ['ee/server/src/components/settings/integrations/salesbuildr/SalesbuildrMappingManager', ['query.trim().length < 2']],
    ['packages/inventory/src/components/ImportOpeningBalances', ['!csvText.trim()']],
  ] as const)('%s exposes each condition on a labelled field', (component, checks) => {
    const fields = elements(component, 'FormField');
    for (const check of checks) {
      expect(fields.some(field => field.label && field.error?.includes(check)), check).toBe(true);
    }
  });

  it('checks a new item separately from saving the checklist', () => {
    const name = 'server/src/components/settings/general/ChecklistTemplatesSettings';
    const add = elements(name, 'CreateButton').find(button => button.onClick === '{handleAddItem}');
    expect(add?.disabled).toBe('{addingItem}');
    expect(elements(name, 'Form').some(form => form.nested && form.ref === '{itemForm}')).toBe(true);
  });

  it.each([
    ['packages/notifications/src/components/settings/ApplyEmailBrandingDialog', 'confirm-apply-email-branding', 'applying'],
    ['packages/documents/src/components/kb/KBImportDialog', 'kb-import-submit', 'importing'],
    ['ee/server/src/components/settings/integrations/salesbuildr/SalesbuildrMappingManager', 'salesbuildr-relink-search', 'searching'],
  ])('%s submits even with empty fields', (component, id, busy) => {
    const button = elements(component, 'Button').find(button => button.id === JSON.stringify(id));
    expect(button?.type).toBe('"submit"');
    expect(button?.disabled).toBe('{' + busy + '}');
    if (button?.form) expect(elements(component, 'Form').some(form => form.id === button.form)).toBe(true);
  });
});
