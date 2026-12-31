/** @vitest-environment jsdom */

/**
 * T176 (behaviour) — F096 of `ee/plans/2026-11-21-itil-remediation` (`priority-pickers`).
 *
 * The service request editor's ticket-routing priority list, rendered: on a board with the
 * tenant's own priorities it offers those and no ITIL priority (R3), and switching the routing
 * board to an ITIL one replaces the list with Impact and Urgency (R4). The editor is driven
 * through its own board picker, so the test also proves it hands the *selected* board's kind to
 * the filter rather than the definition's first board.
 */
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

const editorData = {
  definitionId: 'definition-1',
  lifecycleState: 'draft' as const,
  basics: {
    name: 'Laptop request',
    description: null,
    icon: null,
    categoryId: null,
    categoryName: null,
    sortOrder: 0,
    availableCategories: [],
  },
  linkage: { linkedServiceId: null, linkedServiceName: null },
  form: { schema: { fields: [] } },
  execution: {
    executionProvider: 'ticket-only',
    executionConfig: { boardId: 'board-own', statusId: 'status-own', priorityId: 'priority-own-high' },
    formBehaviorProvider: 'basic',
    formBehaviorConfig: {},
    visibilityProvider: 'all-authenticated-client-users',
    visibilityConfig: {},
    audience: { join: 'and', clauses: [] },
    removedAudienceReferences: [],
    availableExecutionProviders: [{ key: 'ticket-only', displayName: 'Ticket only', executionMode: 'ticket' }],
    availableFormBehaviorProviders: [{ key: 'basic', displayName: 'Basic' }],
    availableVisibilityProviders: [{ key: 'all-authenticated-client-users', displayName: 'All users' }],
    showWorkflowExecutionConfigPanel: false,
    showAdvancedFormBehaviorConfigPanel: false,
  },
  publish: { publishedVersionNumber: null, publishedAt: null, draftUpdatedAt: new Date('2026-11-01') },
};

const boards = [
  { board_id: 'board-own', board_name: 'Support', priority_type: 'custom', category_type: 'custom', is_inactive: false },
  { board_id: 'board-itil', board_name: 'ITIL Desk', priority_type: 'itil', category_type: 'itil', is_inactive: false },
];

const priorities = [
  { priority_id: 'priority-own-high', priority_name: 'High', item_type: 'ticket', is_from_itil_standard: false, order_number: 1 },
  { priority_id: 'priority-own-low', priority_name: 'Low', item_type: 'ticket', is_from_itil_standard: false, order_number: 2 },
  { priority_id: 'priority-itil-1', priority_name: 'P1 - Critical', item_type: 'ticket', is_from_itil_standard: true, itil_priority_level: 1 },
  { priority_id: 'priority-itil-3', priority_name: 'P3 - Medium', item_type: 'ticket', is_from_itil_standard: true, itil_priority_level: 3 },
];

const boardData: Record<string, { statuses: unknown[]; categories: unknown[]; boardConfig: unknown }> = {
  'board-own': {
    statuses: [{ status_id: 'status-own', name: 'New', is_closed: false, is_default: true }],
    categories: [],
    boardConfig: { category_type: 'custom', priority_type: 'custom' },
  },
  'board-itil': {
    statuses: [{ status_id: 'status-itil', name: 'New', is_closed: false, is_default: true }],
    categories: [],
    boardConfig: { category_type: 'itil', priority_type: 'itil' },
  },
};

vi.mock('next/navigation', () => ({
  useParams: () => ({ definitionId: 'definition-1' }),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => '/msp/service-requests/definition-1',
}));

vi.mock('next/link', () => ({
  __esModule: true,
  default: ({ children }: { children: React.ReactNode }) => <span>{children}</span>,
}));

vi.mock('./actions', () => ({
  getServiceRequestDefinitionEditorDataAction: vi.fn(async () => editorData),
  listServiceRequestDefinitionSubmissionsAction: vi.fn(async () => []),
  getServiceRequestDefinitionSubmissionDetailAction: vi.fn(async () => null),
  validateServiceRequestDefinitionForPublishAction: vi.fn(async () => ({ errors: [] })),
  getServiceRequestTicketRoutingReferenceDataAction: vi.fn(async () => ({ boards, priorities, users: [] })),
  getServiceRequestTicketRoutingBoardDataAction: vi.fn(async (boardId: string) => boardData[boardId]),
  publishServiceRequestDefinitionAction: vi.fn(),
  saveServiceRequestDefinitionDraftAction: vi.fn(),
  searchLinkedServicesForDefinitionAction: vi.fn(async () => []),
  updateServiceRequestBasicsAction: vi.fn(),
  updateServiceRequestFormBehaviorConfigAction: vi.fn(),
  updateServiceRequestFormBehaviorProviderAction: vi.fn(),
  updateServiceRequestExecutionConfigAction: vi.fn(),
  setLinkedServiceForDefinitionAction: vi.fn(),
  updateServiceRequestExecutionProviderAction: vi.fn(),
  updateServiceRequestAudienceAction: vi.fn(),
  updateServiceRequestVisibilityProviderAction: vi.fn(),
}));

vi.mock('@alga-psa/ui', () => ({
  useDrawer: () => ({ openDrawer: vi.fn(), replaceDrawer: vi.fn() }),
}));

vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useOptionalI18n: () => undefined,
  useTranslation: () => ({
    t: (key: string, options?: { defaultValue?: string }) => options?.defaultValue ?? key,
  }),
  useFormatters: () => ({ formatDate: (value: unknown) => String(value), formatDateTime: (value: unknown) => String(value) }),
}));

vi.mock('react-hot-toast', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

vi.mock('@alga-psa/ui/components/settings/general/BoardPicker', () => ({
  BoardPicker: ({ boards: options, onSelect }: { boards: Array<{ board_id: string; board_name: string }>; onSelect: (id: string) => void }) => (
    <div>
      {options.map((board) => (
        <button key={board.board_id} type="button" onClick={() => onSelect(board.board_id)}>
          Route to {board.board_name}
        </button>
      ))}
    </div>
  ),
}));

vi.mock('@alga-psa/ui/components/tickets/PrioritySelect', () => ({
  PrioritySelect: ({ id, options }: { id: string; options: Array<{ value: string; label: string }> }) => (
    <select data-testid={id}>
      {options.map((option) => (
        <option key={option.value} value={option.value}>{option.label}</option>
      ))}
    </select>
  ),
}));

vi.mock('@alga-psa/ui/components/CustomSelect', () => ({
  __esModule: true,
  default: ({ id, options, value }: { id?: string; options?: Array<{ value: string; label: string }>; value?: string }) => (
    <select data-testid={id} value={value ?? ''} onChange={() => undefined}>
      <option value="" />
      {(options ?? []).map((option) => (
        <option key={option.value} value={option.value}>{option.label}</option>
      ))}
    </select>
  ),
  SelectOption: {},
}));

vi.mock('@alga-psa/tickets/components', () => ({ CategoryPicker: () => <div data-testid="category-picker" /> }));
vi.mock('@alga-psa/tickets/actions/optimizedTicketActions', () => ({ getConsolidatedTicketData: vi.fn() }));
vi.mock('@alga-psa/msp-composition/tickets/MspTicketDetailsContainerClient', () => ({
  __esModule: true,
  default: () => null,
}));
vi.mock('@alga-psa/surveys/actions/survey-actions/surveyDashboardActions', () => ({ getSurveyTicketSummary: vi.fn() }));
vi.mock('@alga-psa/user-composition/actions', () => ({ getUserAvatarUrlsBatchAction: vi.fn() }));
vi.mock('@alga-psa/ui/components/UserPicker', () => ({ __esModule: true, default: () => null }));
vi.mock('@alga-psa/ui/components/TemplateTokenInput', () => ({ TemplateTokenInput: () => null }));
vi.mock('./ServiceRequestAudienceEditor', () => ({ ServiceRequestAudienceEditor: () => null }));
vi.mock('./AnswerMappingSection', () => ({ AnswerMappingSection: () => null }));
vi.mock('./SubmissionMappingPanel', () => ({ SubmissionMappingPanel: () => null }));
vi.mock('./DeleteServiceRequestDefinitionDialog', () => ({ DeleteServiceRequestDefinitionDialog: () => null }));
vi.mock('./ServiceRequestIconPicker', () => ({ ServiceRequestIconPicker: () => null }));
vi.mock('../../client-portal/request-services/ServiceRequestCard', () => ({ ServiceRequestCard: () => null }));
vi.mock('../../../components/service-requests/ServiceRequestFormRenderer', () => ({ ServiceRequestFormRenderer: () => null }));

import ServiceRequestDefinitionEditorPage from './ServiceRequestDefinitionEditorPage';

const priorityOptionLabels = () =>
  Array.from((screen.getByTestId('service-request-ticket-priority-id') as HTMLSelectElement).options).map(
    (option) => option.textContent
  );

describe('service request editor ticket routing priorities', () => {
  afterEach(() => cleanup());

  it("T176: a board with the tenant's own priorities offers those and no ITIL priority", async () => {
    render(<ServiceRequestDefinitionEditorPage />);
    await waitFor(() => expect(priorityOptionLabels()).toEqual(['High', 'Low']));
  });

  it('T176: routing to an ITIL board replaces the priority list with Impact and Urgency', async () => {
    render(<ServiceRequestDefinitionEditorPage />);
    await waitFor(() => expect(priorityOptionLabels()).toEqual(['High', 'Low']));

    fireEvent.click(await screen.findByText('Route to ITIL Desk'));

    await waitFor(() => {
      expect(screen.queryByTestId('service-request-ticket-priority-id')).toBeNull();
      expect(screen.getByTestId('service-request-ticket-itil-impact')).toBeTruthy();
      expect(screen.getByTestId('service-request-ticket-itil-urgency')).toBeTruthy();
    });

    // Back on the custom board the list is the tenant's own priorities again, never the ITIL ones.
    fireEvent.click(await screen.findByText('Route to Support'));
    await waitFor(() => expect(priorityOptionLabels()).toEqual(['High', 'Low']));
  });
});
