// @vitest-environment jsdom
import React from 'react';
import fs from 'node:fs';
import path from 'node:path';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const en = JSON.parse(
  fs.readFileSync(path.resolve(__dirname, '../../../../public/locales/en/msp/service-requests.json'), 'utf8')
);
const lookup = (key: string): string | undefined => {
  const value = key.split('.').reduce<unknown>(
    (node, part) => (node && typeof node === 'object' ? (node as Record<string, unknown>)[part] : undefined),
    en
  );
  return typeof value === 'string' ? value : undefined;
};

const state = vi.hoisted(() => ({
  searchParams: new URLSearchParams(),
  editorData: vi.fn(),
  listSubmissions: vi.fn(),
  submissionDetail: vi.fn(),
  validateForPublish: vi.fn(),
}));

const stubModule = (overrides: Record<string, unknown> = {}) =>
  new Proxy(overrides, {
    get: (target, key) => {
      if (key === 'then') return undefined;
      if (key === '__esModule') return true;
      return key in target ? target[key as string] : vi.fn().mockResolvedValue(null);
    },
    has: () => true,
  });

vi.mock('next/navigation', () => ({
  useParams: () => ({ definitionId: 'definition-1' }),
  usePathname: () => '/msp/service-requests/definition-1',
  useSearchParams: () => state.searchParams,
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
}));
vi.mock('@alga-psa/ui', () => ({ useDrawer: () => ({ openDrawer: vi.fn(), replaceDrawer: vi.fn(), closeDrawer: vi.fn() }) }));
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useOptionalI18n: () => undefined,
  useTranslation: () => ({
    t: (key: string, options?: { defaultValue?: string }) => lookup(key) ?? options?.defaultValue ?? key,
  }),
  useFormatters: () => ({ formatDate: (value: unknown) => String(value), locale: 'en' }),
}));
vi.mock('react-hot-toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('./actions', () => stubModule({
  getServiceRequestDefinitionEditorDataAction: state.editorData,
  getServiceRequestTicketRoutingReferenceDataAction: vi.fn().mockResolvedValue({ boards: [], priorities: [], users: [] }),
  listServiceRequestDefinitionSubmissionsAction: state.listSubmissions,
  getServiceRequestDefinitionSubmissionDetailAction: state.submissionDetail,
  validateServiceRequestDefinitionForPublishAction: state.validateForPublish,
}));
vi.mock('./ServiceRequestAudienceEditor', () => ({ ServiceRequestAudienceEditor: () => <div data-testid="audience-editor" /> }));
vi.mock('./AnswerMappingSection', () => ({ AnswerMappingSection: () => null }));
vi.mock('./SubmissionMappingPanel', () => ({ SubmissionMappingPanel: () => null }));
vi.mock('./DeleteServiceRequestDefinitionDialog', () => ({ DeleteServiceRequestDefinitionDialog: () => null }));
vi.mock('./ServiceRequestIconPicker', () => ({ ServiceRequestIconPicker: () => null, default: () => null }));
vi.mock('@alga-psa/msp-composition/tickets/MspTicketDetailsContainerClient', () => ({ default: () => null }));
vi.mock('@alga-psa/user-composition/actions', () => stubModule());
vi.mock('@alga-psa/tickets/components', () => stubModule({ CategoryPicker: () => null }));
vi.mock('@alga-psa/tickets/actions/optimizedTicketActions', () => stubModule());
vi.mock('@alga-psa/surveys/actions/survey-actions/surveyDashboardActions', () => stubModule());
vi.mock('@alga-psa/ui/components/settings/general/BoardPicker', () => ({ BoardPicker: () => null }));
vi.mock('@alga-psa/ui/components/tickets/PrioritySelect', () => ({ PrioritySelect: () => null }));
vi.mock('@alga-psa/ui/components/UserPicker', () => ({ default: () => null }));
vi.mock('@alga-psa/ui/components/TemplateTokenInput', () => ({ TemplateTokenInput: () => null }));

const { default: ServiceRequestDefinitionEditorPage } = await import('./ServiceRequestDefinitionEditorPage');

function makeEditorData() {
  return {
    definitionId: 'definition-1',
    lifecycleState: 'published',
    basics: { name: 'Firewall Request', description: null, icon: null, categoryId: null, categoryName: null, sortOrder: 0, availableCategories: [] },
    linkage: { linkedServiceId: null, linkedServiceName: null },
    form: { schema: { fields: [] } },
    execution: {
      executionProvider: 'ticket-only',
      executionConfig: {},
      formBehaviorProvider: 'basic',
      formBehaviorConfig: {},
      visibilityProvider: 'all-authenticated-client-users',
      visibilityConfig: {},
      audience: { mode: 'everyone' },
      removedAudienceReferences: [],
      availableExecutionProviders: [],
      availableFormBehaviorProviders: [],
      availableVisibilityProviders: [],
      showWorkflowExecutionConfigPanel: false,
      showAdvancedFormBehaviorConfigPanel: false,
    },
    publish: { publishedVersionNumber: 1, publishedAt: new Date().toISOString(), draftUpdatedAt: new Date().toISOString() },
  };
}

describe('ServiceRequestDefinitionEditorPage ?submissionId deep link', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    state.searchParams = new URLSearchParams();
    state.editorData.mockResolvedValue(makeEditorData());
    state.validateForPublish.mockResolvedValue({ errors: [] });
    state.listSubmissions.mockResolvedValue([
      {
        submission_id: 'sub-1',
        request_name: 'Firewall Request',
        requester_user_id: 'user-1',
        client_id: 'client-1',
        contact_id: null,
        execution_status: 'succeeded',
        created_ticket_id: null,
        workflow_execution_id: null,
        submitted_at: '2026-12-21T14:30:00.000Z',
      },
    ]);
  });

  afterEach(cleanup);

  it('auto-loads the deep-linked submission detail and scrolls the submissions section into view', async () => {
    state.searchParams = new URLSearchParams('submissionId=sub-1');
    const scrollIntoView = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoView;
    state.submissionDetail.mockResolvedValue({
      submission_id: 'sub-1',
      definition_id: 'definition-1',
      definition_version_id: 'version-1',
      definition_version_number: 1,
      request_name: 'Firewall Request',
      requester_user_id: 'user-1',
      requester_user_name: 'Ada Lovelace',
      client_id: 'client-1',
      client_name: 'ACME Corp',
      contact_id: null,
      contact_name: null,
      execution_status: 'succeeded',
      execution_error_summary: null,
      created_ticket_id: null,
      created_ticket_display: null,
      workflow_execution_id: null,
      submitted_at: '2026-12-21T14:30:00.000Z',
      submitted_payload: {},
      form_schema_snapshot: { fields: [] },
      lookup_labels: {},
      attachments: [],
      audit_events: [],
    });

    render(<ServiceRequestDefinitionEditorPage />);

    expect(await screen.findByText(en.editor.submissions.detailTitle)).toBeTruthy();
    expect(state.submissionDetail).toHaveBeenCalledWith('definition-1', 'sub-1');
    expect(screen.getByText('Ada Lovelace')).toBeTruthy();
    expect(screen.getByText('ACME Corp')).toBeTruthy();
    await waitFor(() => expect(scrollIntoView).toHaveBeenCalled());
  });

  it('still scrolls the submissions section into view when publish validation finishes after submission detail loads', async () => {
    state.searchParams = new URLSearchParams('submissionId=sub-1');
    const scrollIntoView = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoView;
    let resolveValidation!: (value: { errors: string[] }) => void;
    state.validateForPublish.mockImplementation(
      () => new Promise<{ errors: string[] }>((resolve) => { resolveValidation = resolve; })
    );
    state.submissionDetail.mockResolvedValue({
      submission_id: 'sub-1',
      definition_id: 'definition-1',
      definition_version_id: 'version-1',
      definition_version_number: 1,
      request_name: 'Firewall Request',
      requester_user_id: 'user-1',
      requester_user_name: 'Ada Lovelace',
      client_id: 'client-1',
      client_name: 'ACME Corp',
      contact_id: null,
      contact_name: null,
      execution_status: 'succeeded',
      execution_error_summary: null,
      created_ticket_id: null,
      created_ticket_display: null,
      workflow_execution_id: null,
      submitted_at: '2026-12-21T14:30:00.000Z',
      submitted_payload: {},
      form_schema_snapshot: { fields: [] },
      lookup_labels: {},
      attachments: [],
      audit_events: [],
    });

    render(<ServiceRequestDefinitionEditorPage />);

    // Wait until submission detail has loaded while loading is still true
    await waitFor(() => expect(state.validateForPublish).toHaveBeenCalled());
    expect(scrollIntoView).not.toHaveBeenCalled();

    // Now finish publish validation so loading clears and #service-request-editor-submissions mounts
    resolveValidation({ errors: [] });

    expect(await screen.findByText(en.editor.submissions.detailTitle)).toBeTruthy();
    await waitFor(() => expect(scrollIntoView).toHaveBeenCalledTimes(1));
  });

  it('leaves the editor functional when ?submissionId does not belong to this definition', async () => {
    state.searchParams = new URLSearchParams('submissionId=foreign-sub');
    state.submissionDetail.mockResolvedValue(null);

    render(<ServiceRequestDefinitionEditorPage />);

    expect(await screen.findByText(en.editor.submissions.title)).toBeTruthy();
    await waitFor(() => expect(state.submissionDetail).toHaveBeenCalledWith('definition-1', 'foreign-sub'));
    expect(screen.queryByText(en.editor.submissions.detailTitle)).toBeNull();
  });

  it('leaves the editor functional when loading an invalid ?submissionId fails', async () => {
    state.searchParams = new URLSearchParams('submissionId=not-a-uuid');
    state.submissionDetail.mockRejectedValue(new Error('invalid input syntax for type uuid'));

    render(<ServiceRequestDefinitionEditorPage />);

    expect(await screen.findByText(en.editor.submissions.title)).toBeTruthy();
    await waitFor(() => expect(state.submissionDetail).toHaveBeenCalledWith('definition-1', 'not-a-uuid'));
    expect(screen.queryByText(en.editor.submissions.detailTitle)).toBeNull();
  });
});
