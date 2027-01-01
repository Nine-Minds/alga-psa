/** @vitest-environment jsdom */

import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import de from '../../../../../../server/public/locales/de/msp/workflows.json';

const startWorkflowRunAction = vi.fn();
const translatedKeys = vi.hoisted(() => new Set<string>());
// Set to a locale file to read its texts; null reads the English defaults.
const locale = vi.hoisted(() => ({ messages: null as Record<string, unknown> | null }));

vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) => {
      translatedKeys.add(key);
      const translated = locale.messages
        && key.split('.').reduce<any>((value, segment) => value?.[segment], locale.messages);
      return String(translated ?? options?.defaultValue ?? key).replace(/\{\{(\w+)\}\}/g, (_match, name) => String(options?.[name] ?? ''));
    },
  }),
}));
vi.mock('../WorkflowActionInputFixedPicker', () => ({
  WorkflowActionInputFixedPicker: () => null,
  WORKFLOW_FIXED_PICKER_SUPPORTED_RESOURCES: new Set(['ticket', 'contact', 'user']),
}));
vi.mock('../workflowRunRecordResolvers', () => ({ WORKFLOW_RUN_RECORD_SOURCES: {} }));
vi.mock('@alga-psa/tickets/actions/ticketActions', () => ({ getTicketById: vi.fn() }));
vi.mock('@alga-psa/user-composition/actions', () => ({ getCurrentUser: vi.fn().mockResolvedValue({ tenant: 'tenant-1' }) }));
vi.mock('@alga-psa/workflows/actions', () => ({
  getWorkflowSchemaAction: vi.fn().mockResolvedValue({
    schema: {
      type: 'object',
      required: ['messageId', 'note'],
      properties: {
        messageId: { type: 'string', format: 'uuid', description: 'Message ID' },
        note: { type: 'string' },
      },
    },
  }),
  getLatestWorkflowRunAction: vi.fn().mockResolvedValue(null),
  listWorkflowSchemaRefsAction: vi.fn().mockResolvedValue({ refs: [] }),
  listWorkflowDefinitionVersionsAction: vi.fn().mockResolvedValue({ versions: [{ version: 1 }] }),
  startWorkflowRunAction: (...args: unknown[]) => startWorkflowRunAction(...args),
  getEventCatalogEntries: vi.fn().mockResolvedValue([{ event_type: 'TICKET_CREATED', payload_schema_ref: 'payload.TicketCreated.v1' }]),
  getEventCatalogEntryByEventType: vi.fn().mockResolvedValue(null),
}));

import WorkflowRunDialog from '../WorkflowRunDialog';
import { clearWorkflowRunDraft } from '../workflowRunDraftStore';

afterEach(() => {
  cleanup();
  startWorkflowRunAction.mockReset();
  window.localStorage.clear();
  locale.messages = null;
  clearWorkflowRunDraft('workflow-1');
});

const renderDialog = async () => {
  await act(async () => {
    render(
      <WorkflowRunDialog
        isOpen
        onClose={vi.fn()}
        workflowId="workflow-1"
        payloadSchemaRef="payload.Test.v1"
        publishedVersion={1}
      />
    );
  });
  await waitFor(() => expect(document.getElementById('run-form-messageId')).toBeTruthy());
};

describe('Run dialog payload problems', () => {
  it('puts each server-reported problem next to its field, by name', async () => {
    startWorkflowRunAction.mockResolvedValue({
      runId: 'run-1',
      status: 'FAILED',
      payloadValidation: {
        appliesTo: 'input',
        issues: [{ path: ['messageId'], kind: 'format', format: 'uuid' }],
      },
    });
    await renderDialog();
    await act(async () => {
      fireEvent.change(document.getElementById('run-form-messageId')!, { target: { value: 'reply-1' } });
      fireEvent.change(document.getElementById('run-form-note')!, { target: { value: 'Hello' } });
    });
    await act(async () => {
      fireEvent.click(document.getElementById('run-dialog-start-run')!);
    });

    expect(startWorkflowRunAction).toHaveBeenCalledWith(expect.objectContaining({ reportPayloadIssues: true }));
    // Shown in the failure summary and next to the field; never a bare "payload failed validation".
    expect(screen.getByText('Fix these fields, then start the run again')).toBeTruthy();
    expect(screen.getAllByText(/^Message must be an id \(UUID\)/).length).toBeGreaterThan(0);
    expect(screen.queryByText(/failed validation/i)).toBeNull();
  });

  it('clears the "Fix these fields" banner once a field changes', async () => {
    startWorkflowRunAction.mockResolvedValue({
      runId: 'run-1',
      status: 'FAILED',
      payloadValidation: {
        appliesTo: 'input',
        issues: [{ path: ['messageId'], kind: 'format', format: 'uuid' }],
      },
    });
    await renderDialog();
    await act(async () => {
      fireEvent.change(document.getElementById('run-form-messageId')!, { target: { value: 'reply-1' } });
      fireEvent.change(document.getElementById('run-form-note')!, { target: { value: 'Hello' } });
    });
    await act(async () => {
      fireEvent.click(document.getElementById('run-dialog-start-run')!);
    });
    expect(screen.getByText('Fix these fields, then start the run again')).toBeTruthy();

    await act(async () => {
      fireEvent.change(document.getElementById('run-form-note')!, { target: { value: 'Hello again' } });
    });
    expect(screen.queryByText('Fix these fields, then start the run again')).toBeNull();
  });

  it('wraps launch error details as prose', async () => {
    const message = 'Failed to connect before the deadline';
    startWorkflowRunAction.mockResolvedValue({
      runId: 'run-1',
      status: 'FAILED',
      launchFailure: { reason: 'runtime_unavailable', message },
    });
    await renderDialog();
    fireEvent.change(document.getElementById('run-form-messageId')!, { target: { value: '11111111-1111-4111-8111-111111111111' } });
    fireEvent.change(document.getElementById('run-form-note')!, { target: { value: 'Hello' } });
    fireEvent.click(document.getElementById('run-dialog-start-run')!);

    const detail = await screen.findByText(message);
    expect(detail).toHaveClass('whitespace-pre-wrap', 'break-words');
    expect(detail.closest('code, pre, .font-code, .font-identifier')).toBeNull();
  });

  it('translates the message for a start without a run id', async () => {
    startWorkflowRunAction.mockResolvedValue({});
    await renderDialog();
    await act(async () => {
      fireEvent.change(document.getElementById('run-form-messageId')!, { target: { value: '11111111-1111-4111-8111-111111111111' } });
      fireEvent.change(document.getElementById('run-form-note')!, { target: { value: 'Hello' } });
    });
    await act(async () => {
      fireEvent.click(document.getElementById('run-dialog-start-run')!);
    });

    expect(await screen.findByText('The server did not return a run id for the started run.')).toBeTruthy();
    expect(translatedKeys).toContain('runDialog.startFailure.missingRunId');
  });

  it.each([
    ['en', null, 'Schema & events', /^Selected event \(TICKET_CREATED\) may not match this workflow's trigger \(none\)\. /],
    ['de', de, de.runDialog.sections.schemaAndEvents, /^Das gewählte Ereignis \(TICKET_CREATED\) .* Auslöser dieses Workflows \(keiner\) überein\. /],
  ])('says in the reader\'s language that the workflow has no trigger event (%s)', async (_name, messages, section, warning) => {
    locale.messages = messages;
    window.localStorage.setItem(
      'workflow-run-options:workflow-1',
      JSON.stringify({ eventType: 'TICKET_CREATED', schemaSource: 'event' })
    );
    await renderDialog();
    fireEvent.click(screen.getByText(section));

    expect(await screen.findByText(warning)).toBeTruthy();
  });

  it('offers a test id for a synthetic id field', async () => {
    await renderDialog();
    await act(async () => {
      fireEvent.click(document.getElementById('run-form-generate-id-messageId')!);
    });
    const value = (document.getElementById('run-form-messageId') as HTMLInputElement).value;
    expect(value).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
  });
});
