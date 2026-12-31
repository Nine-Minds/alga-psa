// @vitest-environment jsdom
import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { TFunction } from 'i18next';
import { SubmissionMappingPanel } from './SubmissionMappingPanel';

const actions = vi.hoisted(() => ({
  get: vi.fn(),
  list: vi.fn(),
  preview: vi.fn(),
  apply: vi.fn(),
}));

const toast = vi.hoisted(() => ({ error: vi.fn(), success: vi.fn() }));

vi.mock('./actions', () => ({
  getServiceRequestAnswerMappingEditorDataAction: actions.get,
  listServiceRequestSubmissionMappingApplicationsAction: actions.list,
  previewServiceRequestAnswerMappingAction: actions.preview,
  applyServiceRequestAnswerMappingAction: actions.apply,
}));

vi.mock('react-hot-toast', () => ({ toast }));

vi.mock('@alga-psa/ui/components/Tooltip', () => ({
  Tooltip: ({ content, children }: { content: React.ReactNode; children: React.ReactNode }) => (
    <div data-testid="tooltip" data-content={String(content)}>{children}</div>
  ),
}));

vi.mock('@alga-psa/ui/components/DataTable', () => ({
  DataTable: ({ id, data }: { id: string; data: unknown[] }) => <div data-testid={id}>{data.length}</div>,
}));

const t = ((key: string) => key) as unknown as TFunction;
const NO_MAPPING = 'editor.submissions.mapping.noPublishedMapping';

function editorData(currentVersionId: string | null) {
  return { currentVersionId, targetFieldCatalog: [] };
}

function renderPanel(mappingRefreshKey = 0) {
  return (
    <SubmissionMappingPanel
      definitionId="definition-1"
      submissionId="submission-1"
      mappingRefreshKey={mappingRefreshKey}
      questionLabel={(key) => key ?? ''}
      t={t}
      formatDate={() => ''}
      onApplied={() => undefined}
    />
  );
}

const previewButton = () => screen.getByRole('button', { name: 'editor.submissions.mapping.preview' });
const applyButton = () => screen.getByRole('button', { name: 'editor.submissions.mapping.apply' });

describe('SubmissionMappingPanel', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    actions.list.mockResolvedValue([]);
  });

  it('disables preview and apply with an explanatory tooltip when no mapping is published', async () => {
    actions.get.mockResolvedValue(editorData(null));
    render(renderPanel());

    await waitFor(() => expect(screen.getAllByTestId('tooltip')).toHaveLength(2));
    expect(screen.getAllByTestId('tooltip')[0].getAttribute('data-content')).toBe(NO_MAPPING);
    expect(previewButton()).toHaveProperty('disabled', true);
    expect(applyButton()).toHaveProperty('disabled', true);
  });

  it('enables the buttons once the parent reports a publish', async () => {
    actions.get.mockResolvedValueOnce(editorData(null)).mockResolvedValueOnce(editorData('version-1'));
    const view = render(renderPanel(0));
    await waitFor(() => expect(screen.getAllByTestId('tooltip')).toHaveLength(2));

    view.rerender(renderPanel(1));

    await waitFor(() => expect(previewButton()).toHaveProperty('disabled', false));
    expect(screen.queryByTestId('tooltip')).toBeNull();
  });

  it('renders the dry run for a published mapping', async () => {
    actions.get.mockResolvedValue(editorData('version-1'));
    actions.preview.mockResolvedValue({
      success: true,
      data: { mappingVersionNumber: 3, results: [{ ruleId: 'rule-1' }] },
    });
    render(renderPanel());
    await waitFor(() => expect(previewButton()).toHaveProperty('disabled', false));

    fireEvent.click(previewButton());

    await waitFor(() =>
      expect(screen.getByTestId('service-request-submission-mapping-preview-table-submission-1').textContent).toBe('1')
    );
  });

  it('falls back to the disabled state, without an error toast, when the server reports no published mapping', async () => {
    actions.get.mockResolvedValue(editorData('version-1'));
    actions.preview.mockResolvedValue({ success: false, code: 'NO_PUBLISHED_MAPPING' });
    render(renderPanel());
    await waitFor(() => expect(previewButton()).toHaveProperty('disabled', false));

    fireEvent.click(previewButton());

    await waitFor(() => expect(screen.getAllByTestId('tooltip')).toHaveLength(2));
    expect(previewButton()).toHaveProperty('disabled', true);
    expect(toast.error).not.toHaveBeenCalled();
  });
});
