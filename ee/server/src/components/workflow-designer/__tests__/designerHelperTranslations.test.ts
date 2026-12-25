import type { TFunction } from 'i18next';
import { describe, expect, it } from 'vitest';

import { WORKFLOW_CAUGHT_ERROR_FIELDS } from '@alga-psa/workflows/authoring';
import type { WorkflowDefinition } from '@alga-psa/workflows/runtime/client';

import deWorkflows from '../../../../../../server/public/locales/de/msp/workflows.json';
import { englishText, getWorkflowCaughtErrorFields } from '../expression-editor/workflowMetaDescriptions';
import { TypeCompatibility, getCompatibilityLabel } from '../mapping/typeCompatibility';
import { buildDataContext } from '../workflowDataContext';
import { buildWorkflowReferenceFieldOptions } from '../workflowReferenceOptions';
import { validateWorkflowSaveAsPathShape } from '../workflowSaveAsPath';
import {
  WORKFLOW_TRIGGER_EVENT_CATEGORY_KEY_UNKNOWN,
  buildWorkflowTriggerEventCategoryOptions,
  buildWorkflowTriggerEventOptions,
} from '../workflowTriggerEventOptions';

/** Reads the German file and fails on a key it does not have, like `a.b.transform.assign.label`. */
const tDe = ((key: string, options: Record<string, string> = {}) => {
  const find = (node: unknown, parts: string[]): unknown => {
    if (parts.length === 0) return node;
    if (!node || typeof node !== 'object') return undefined;
    for (let length = 1; length <= parts.length; length += 1) {
      const found = find((node as Record<string, unknown>)[parts.slice(0, length).join('.')], parts.slice(length));
      if (found !== undefined) return found;
    }
    return undefined;
  };
  const text = find(deWorkflows, key.split('.'));
  if (typeof text !== 'string') throw new Error(`No German text for ${key}`);
  return text.replace(/\{\{(\w+)\}\}/g, (_match, name: string) => options[name]);
}) as unknown as TFunction;

describe('workflow designer helper texts', () => {
  it('labels every type compatibility', () => {
    expect(Object.values(TypeCompatibility).map((value) => getCompatibilityLabel(value, tDe))).toEqual([
      'Exakte Übereinstimmung',
      'Kann konvertiert werden',
      'Inkompatible Typen',
      'Unbekannte Kompatibilität',
    ]);
  });

  it('labels the trigger categories and events the catalog does not name', () => {
    const uncategorised = [{ event_type: 'misc.changed', name: 'Misc', category: null }] as unknown as Parameters<
      typeof buildWorkflowTriggerEventCategoryOptions
    >[0];

    expect(buildWorkflowTriggerEventCategoryOptions(uncategorised, 'missing.event', tDe).map((option) => option.label)).toEqual([
      'Sonstige',
      'Unbekanntes Ereignis',
    ]);
    expect(
      buildWorkflowTriggerEventOptions(uncategorised, WORKFLOW_TRIGGER_EVENT_CATEGORY_KEY_UNKNOWN, 'missing.event', tDe)[0].label
    ).toBe('Unbekanntes Ereignis (missing.event)');
  });

  it('explains a save path it refuses', () => {
    expect(validateWorkflowSaveAsPathShape('payload', tDe)?.message).toBe('„payload“ ist ein reservierter Variablenname');
    for (const path of ['/', 'vars.', 'vars.1abc']) {
      expect(validateWorkflowSaveAsPathShape(path, tDe)?.message, path).toBeTruthy();
    }
    expect(validateWorkflowSaveAsPathShape('ticketDefaults', tDe)).toBeNull();
  });

  it('describes the data a step inside a Catch can read', () => {
    const definition = {
      id: 'wf',
      version: 1,
      name: 'Workflow',
      payloadSchemaRef: 'payload.Test.v1',
      steps: [
        { id: 'assign', type: 'transform.assign', config: { assign: { sender: { $expr: 'payload.sender' } } } },
        {
          id: 'guard',
          type: 'control.tryCatch',
          captureErrorAs: 'failure',
          try: [],
          catch: [{ id: 'inside', type: 'state.set', config: {} }],
        },
      ],
    } as unknown as WorkflowDefinition;

    const context = buildDataContext(definition, 'inside', [], null, tDe);
    expect(context.steps.map((step) => step.stepName)).toEqual([
      'Von diesem Try/Catch abgefangener Fehler',
      tDe('designer.palette.nodes.transform.assign.label'),
    ]);
    expect(context.globals.meta.map((field) => field.description)).toEqual(['Workflow-Status', 'Trace-ID', 'Workflow-Tags']);
    expect(context.globals.error[0].description).toBe('Was schiefgelaufen ist');
    expect(context.steps[0].fields[0].description).toBe('Was schiefgelaufen ist');

    const labels = buildWorkflowReferenceFieldOptions(null, context, tDe).map((option) => option.label);
    expect(labels).toContain('⚠️ error (von diesem Try/Catch abgefangen)');
    expect(labels).toContain('error.message (Was schiefgelaufen ist)');
  });

  it('keeps the English copy of the caught-error fields equal to the shared definition', () => {
    expect(getWorkflowCaughtErrorFields(englishText)).toEqual(WORKFLOW_CAUGHT_ERROR_FIELDS);
  });
});
