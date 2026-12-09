import { beforeAll, describe, expect, it } from 'vitest';

import { zodToWorkflowJsonSchema } from '@alga-psa/event-schemas';
import { registerBusinessOperationsActionsV2 } from '../actions/registerBusinessOperationsActions';
import { getActionRegistryV2 } from '../registries/actionRegistry';
import { buildWorkflowDesignerActionCatalog, type WorkflowDesignerCatalogSourceAction } from '../designer/actionCatalog';

const MAINTENANCE_ACTION_IDS = [
  'assets.get_maintenance',
  'assets.create_maintenance_ticket',
  'assets.complete_maintenance',
  'assets.skip_maintenance',
  'assets.set_maintenance_paused',
] as const;

function catalog() {
  const sourceActions: WorkflowDesignerCatalogSourceAction[] = getActionRegistryV2().list().map((action) => ({
    id: action.id,
    version: action.version,
    ui: action.ui,
    inputSchema: zodToWorkflowJsonSchema(action.inputSchema),
    outputSchema: zodToWorkflowJsonSchema(action.outputSchema),
  }));
  return buildWorkflowDesignerActionCatalog(sourceActions);
}

describe('workflow designer asset catalog grouping from runtime registrations', () => {
  beforeAll(() => {
    if (!getActionRegistryV2().get('assets.find', 1)) {
      registerBusinessOperationsActionsV2();
    }
  });

  it('puts assets.find in its own Asset group with the designer metadata the palette needs', () => {
    const record = catalog().find((entry) => entry.groupKey === 'asset');

    expect(record).toMatchObject({
      groupKey: 'asset',
      label: 'Asset',
      iconToken: 'asset',
      tileKind: 'core-object',
      defaultActionId: 'assets.find',
      allowedActionIds: ['assets.find'],
    });
    expect(record?.description).toBeTruthy();
  });

  it('offers the condition inputs and the grouped outputs a monthly-patch workflow is built from', () => {
    const action = catalog().find((entry) => entry.groupKey === 'asset')?.actions[0];

    expect(action).toMatchObject({ id: 'assets.find', label: 'Find Assets' });
    expect(action?.inputFieldNames).toEqual(
      ['asset_type', 'client_id', 'conditions', 'include_out_of_service', 'limit', 'on_not_found', 'rmm_managed']
    );
    // `clients` and the two summary fields are what make "one ticket per
    // client" and a readable ticket body buildable without a grouping
    // expression the allowlist does not have.
    expect(action?.outputFieldNames).toEqual(
      ['assets', 'clients', 'count', 'first_asset', 'summary_markdown', 'truncated']
    );
  });

  it('leaves the maintenance and ticket asset actions in the groups they already had', () => {
    const records = catalog();
    const maintenance = records.find((entry) => entry.groupKey === 'maintenance');
    const ticket = records.find((entry) => entry.groupKey === 'ticket');

    expect(maintenance?.allowedActionIds).toEqual(expect.arrayContaining([...MAINTENANCE_ACTION_IDS]));
    expect(maintenance?.allowedActionIds).not.toContain('assets.find');
    expect(ticket?.allowedActionIds).toContain('assets.find_associated_tickets');
    expect(ticket?.allowedActionIds).not.toContain('assets.find');
  });

  it('exposes assets.find in exactly one group, and never as a generated app tile', () => {
    const owning = catalog().filter((entry) => entry.allowedActionIds.includes('assets.find'));

    expect(owning.map((entry) => entry.groupKey)).toEqual(['asset']);
    expect(catalog().some((entry) => entry.groupKey === 'app:assets')).toBe(false);
  });

  // `designer.palette.groups.<groupKey>.label` drives the palette tile, the
  // pipeline card title and the config section heading, and the English file
  // is what the per-locale i18n audit holds every other locale to. A built-in
  // group that is missing from it is therefore untranslated on all eleven
  // locales, with no gate catching it — so this asserts the parity directly.
  it('gives every built-in group a translatable label and description', async () => {
    const [{ readFileSync }, { dirname, resolve }, { fileURLToPath }] = await Promise.all([
      import('node:fs'), import('node:path'), import('node:url'),
    ]);
    const localeFile = resolve(
      dirname(fileURLToPath(import.meta.url)),
      '../../../../server/public/locales/en/msp/workflows.json'
    );
    const groups = JSON.parse(readFileSync(localeFile, 'utf8')).designer.palette.groups;

    for (const record of catalog().filter((entry) => entry.tileKind !== 'app')) {
      expect(groups[record.groupKey]?.label, record.groupKey).toBeTruthy();
      expect(groups[record.groupKey]?.description, record.groupKey).toBeTruthy();
    }
  });
});
