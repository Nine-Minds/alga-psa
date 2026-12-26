import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { registerAiActionsV2 } from '../actions/registerAiActions';
import { buildWorkflowDesignerActionCatalog } from '../designer/actionCatalog';
import { initializeWorkflowRuntimeV2 } from '../init';
import { getActionRegistryV2 } from '../registries/actionRegistry';
import { getNodeTypeRegistry } from '../registries/nodeTypeRegistry';

type Labels = Record<string, { label: string }>;

// The designer builds these translation keys at runtime, outside the static fallback check.
it('uses the English designer labels as group, action and node defaults', () => {
  // A static locale import would make Nx add a dependency from shared to server.
  const localeFile = new URL('../../../../server/public/locales/en/msp/workflows.json', import.meta.url);
  const designer: { actions: Labels; palette: { groups: Labels; nodes: Labels } } =
    JSON.parse(readFileSync(localeFile, 'utf8')).designer;

  initializeWorkflowRuntimeV2();
  const actions = getActionRegistryV2();
  if (!actions.get('ai.infer', 1)) registerAiActionsV2();
  const catalog = buildWorkflowDesignerActionCatalog(actions.list().map(({ id, version, ui }) => ({ id, version, ui })));
  const catalogActions = catalog.flatMap((group) => group.actions);

  for (const [key, { label }] of Object.entries(designer.palette.groups)) {
    expect(catalog.find((group) => group.groupKey === key)?.label, key).toBe(label);
  }
  for (const [id, { label }] of Object.entries(designer.actions)) {
    expect(catalogActions.find((action) => action.id === id)?.label, id).toBe(label);
  }
  for (const [id, { label }] of Object.entries(designer.palette.nodes)) {
    expect(getNodeTypeRegistry().get(id)?.ui?.label, id).toBe(label);
  }
});
