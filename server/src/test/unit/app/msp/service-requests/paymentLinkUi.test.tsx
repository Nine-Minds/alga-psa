/**
 * @vitest-environment jsdom
 */
import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

(globalThis as unknown as { React?: typeof React }).React = React;

const mocks = vi.hoisted(() => ({
  copyTextToClipboard: vi.fn(),
  getContactsByClient: vi.fn(),
  listOnBehalfCatalogAction: vi.fn(),
  getOnBehalfDefinitionFormAction: vi.fn(),
  submitOnBehalfServiceRequestAction: vi.fn(),
  getServiceRequestDefinitionEditorDataAction: vi.fn(),
  listServiceRequestDefinitionSubmissionsAction: vi.fn(),
  getServiceRequestDefinitionSubmissionDetailAction: vi.fn(),
  getServiceRequestSubmissionPaymentLinkAction: vi.fn(),
  validateServiceRequestDefinitionForPublishAction: vi.fn(),
  getServiceRequestTicketRoutingReferenceDataAction: vi.fn(),
  getServiceRequestTicketRoutingBoardDataAction: vi.fn(),
}));

const interpolate = (template: string, values: Record<string, unknown> = {}) =>
  template.replace(/\{\{\s*(\w+)\s*\}\}/g, (_match, key) => String(values[key] ?? ''));

vi.mock('next/navigation', () => ({
  useParams: () => ({ definitionId: 'def-1' }),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));

vi.mock('next/link', () => ({
  default: ({ href, children, ...props }: any) => (
    <a href={href} {...props}>
      {children}
    </a>
  ),
}));

vi.mock('@alga-psa/ui/lib/clipboard', () => ({
  copyTextToClipboard: mocks.copyTextToClipboard,
}));

vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({
    t: (key: string, defaultOrOpts?: string | Record<string, unknown>, maybeOpts?: Record<string, unknown>) => {
      const defaultValue =
        typeof defaultOrOpts === 'string'
          ? defaultOrOpts
          : typeof defaultOrOpts?.defaultValue === 'string'
            ? defaultOrOpts.defaultValue
            : key;
      const options = typeof defaultOrOpts === 'string' ? (maybeOpts ?? {}) : (defaultOrOpts ?? {});
      return interpolate(defaultValue, options);
    },
    i18n: { language: 'en' },
    locale: 'en',
  }),
  useFormatters: () => ({
    formatDate: (date: Date) => `FORMATTED(${date.toISOString()})`,
    locale: 'en',
  }),
}));

vi.mock('@alga-psa/ui', () => ({
  useDrawer: () => ({ openDrawer: vi.fn(), closeDrawer: vi.fn() }),
}));

vi.mock('@alga-psa/ui/components/ClientPicker', () => ({
  ClientPicker: () => <div data-testid="client-picker" />,
}));
vi.mock('@alga-psa/ui/components/ContactPicker', () => ({
  ContactPicker: () => <div data-testid="contact-picker" />,
}));
vi.mock('@alga-psa/ui/components/CustomSelect', () => ({
  default: () => <div data-testid="custom-select" />,
}));
vi.mock('@alga-psa/ui/components/ListToolbar', () => ({
  ListPage: ({ children }: any) => <div>{children}</div>,
  ListPageHeading: ({ title }: any) => <h1>{title}</h1>,
}));
vi.mock('@alga-psa/ui/components/RecordPage', () => ({
  RecordPage: ({ children }: any) => <div>{children}</div>,
  RecordHeading: ({ title }: any) => <h1>{title}</h1>,
}));
vi.mock('@alga-psa/ui/components/Alert', () => ({
  Alert: ({ children, ...props }: any) => (
    <div role="region" {...props}>
      {children}
    </div>
  ),
  AlertTitle: ({ children }: any) => <h2>{children}</h2>,
  AlertDescription: ({ children }: any) => <div>{children}</div>,
}));
vi.mock('@alga-psa/ui/components/Card', () => ({
  Card: ({ children, ...props }: any) => <section {...props}>{children}</section>,
}));
vi.mock('@alga-psa/ui/components/Badge', () => ({
  Badge: ({ children }: any) => <span>{children}</span>,
}));
vi.mock('@alga-psa/ui/components/BackNav', () => ({
  default: () => null,
}));
vi.mock('@alga-psa/ui/components/Button', () => ({
  Button: ({ children, ...props }: any) => <button {...props}>{children}</button>,
  buttonVariants: () => 'btn-variant-class',
}));
vi.mock('@alga-psa/ui/components/Input', () => ({
  Input: (props: any) => <input {...props} />,
}));
vi.mock('@alga-psa/ui/components/NumericInput', () => ({
  NumericInput: (props: any) => <input {...props} />,
}));
vi.mock('@alga-psa/ui/components/TextArea', () => ({
  TextArea: (props: any) => <textarea {...props} />,
}));
vi.mock('@alga-psa/ui/components/ConfirmationDialog', () => ({
  ConfirmationDialog: () => null,
}));
vi.mock('@alga-psa/ui/components/CollapseToggleButton', () => ({
  CollapseToggleButton: () => null,
}));
vi.mock('@alga-psa/ui/components/settings/general/BoardPicker', () => ({
  BoardPicker: () => null,
}));
vi.mock('@alga-psa/ui/components/tickets/PrioritySelect', () => ({
  PrioritySelect: () => null,
}));
vi.mock('@alga-psa/ui/components/UserPicker', () => ({
  default: () => null,
}));
vi.mock('@alga-psa/ui/components/TemplateTokenInput', () => ({
  TemplateTokenInput: () => null,
}));
vi.mock('@alga-psa/msp-composition/tickets/MspTicketDetailsContainerClient', () => ({
  default: () => null,
}));
vi.mock('@alga-psa/user-composition/actions', () => ({
  getUserAvatarUrlsBatchAction: vi.fn(async () => ({})),
}));
vi.mock('@alga-psa/tickets/components', () => ({
  CategoryPicker: () => null,
}));
vi.mock('@alga-psa/tickets/actions/ticketCategoryActions', () => ({}));
vi.mock('@alga-psa/tickets/actions/optimizedTicketActions', () => ({
  getConsolidatedTicketData: vi.fn(),
}));
vi.mock('@alga-psa/tickets/lib/itilUtils', () => ({
  calculateItilPriority: vi.fn(),
  ItilLabels: {},
}));
vi.mock('@alga-psa/tickets/lib/boardDefaultPriority', () => ({
  filterPrioritiesForBoard: vi.fn(() => []),
  getDefaultPriorityId: vi.fn(() => null),
}));
vi.mock('@alga-psa/surveys/actions/survey-actions/surveyDashboardActions', () => ({
  getSurveyTicketSummary: vi.fn(),
}));
vi.mock('@alga-psa/clients/actions', () => ({
  getContactsByClient: mocks.getContactsByClient,
}));
vi.mock('server/src/components/service-requests/RequestServiceForm', () => ({
  RequestServiceForm: ({ action }: { action: (formData: FormData) => Promise<void> }) => (
    <button
      type="button"
      onClick={() => {
        const fd = new FormData();
        fd.set('tier', 'pro');
        void action(fd);
      }}
    >
      Trigger submit
    </button>
  ),
}));
vi.mock('server/src/app/msp/service-requests/onBehalfActions', () => ({
  listOnBehalfCatalogAction: mocks.listOnBehalfCatalogAction,
  getOnBehalfDefinitionFormAction: mocks.getOnBehalfDefinitionFormAction,
  submitOnBehalfServiceRequestAction: mocks.submitOnBehalfServiceRequestAction,
}));
vi.mock('server/src/app/msp/service-requests/actions', () => ({
  cancelServiceRequestDefinitionSubmissionAction: vi.fn(),
  deleteServiceRequestDefinitionSubmissionAction: vi.fn(),
  getServiceRequestDefinitionSubmissionDetailAction: mocks.getServiceRequestDefinitionSubmissionDetailAction,
  getServiceRequestDefinitionEditorDataAction: mocks.getServiceRequestDefinitionEditorDataAction,
  getServiceRequestSubmissionPaymentLinkAction: mocks.getServiceRequestSubmissionPaymentLinkAction,
  getServiceRequestTicketRoutingBoardDataAction: mocks.getServiceRequestTicketRoutingBoardDataAction,
  getServiceRequestTicketRoutingReferenceDataAction: mocks.getServiceRequestTicketRoutingReferenceDataAction,
  listServiceRequestDefinitionSubmissionsAction: mocks.listServiceRequestDefinitionSubmissionsAction,
  publishServiceRequestDefinitionAction: vi.fn(),
  saveServiceRequestDefinitionDraftAction: vi.fn(),
  searchLinkedServicesForDefinitionAction: vi.fn(),
  updateServiceRequestBasicsAction: vi.fn(),
  updateServiceRequestFormBehaviorConfigAction: vi.fn(),
  updateServiceRequestFormBehaviorProviderAction: vi.fn(),
  updateServiceRequestExecutionConfigAction: vi.fn(),
  setLinkedServiceForDefinitionAction: vi.fn(),
  updateServiceRequestExecutionProviderAction: vi.fn(),
  updateServiceRequestAudienceAction: vi.fn(),
  updateServiceRequestVisibilityProviderAction: vi.fn(),
  validateServiceRequestDefinitionForPublishAction: mocks.validateServiceRequestDefinitionForPublishAction,
}));
vi.mock('server/src/app/msp/service-requests/AdvancedFormBehaviorHelp', () => ({
  AdvancedFormBehaviorHelp: () => null,
}));
vi.mock('server/src/app/msp/service-requests/DeleteServiceRequestDefinitionDialog', () => ({
  DeleteServiceRequestDefinitionDialog: () => null,
}));
vi.mock('server/src/app/msp/service-requests/ServiceRequestIconPicker', () => ({
  ServiceRequestIconPicker: () => null,
}));
vi.mock('server/src/app/msp/service-requests/AnswerMappingSection', () => ({
  AnswerMappingSection: () => null,
}));
vi.mock('server/src/app/msp/service-requests/ServiceRequestAudienceEditor', () => ({
  ServiceRequestAudienceEditor: () => null,
}));
vi.mock('server/src/app/msp/service-requests/SubmissionMappingPanel', () => ({
  SubmissionMappingPanel: () => null,
}));
vi.mock('server/src/app/client-portal/request-services/ServiceRequestCard', () => ({
  ServiceRequestCard: () => null,
}));
vi.mock('server/src/components/service-requests/ServiceRequestFormRenderer', () => ({
  ServiceRequestFormRenderer: () => null,
}));
vi.mock('server/src/components/service-requests/SubmissionAnswerList', () => ({
  SubmissionAnswerList: () => null,
}));

import { PaymentLinkActions } from '../../../../../app/msp/service-requests/PaymentLinkActions';
import SubmitOnBehalfPage from '../../../../../app/msp/service-requests/submit/SubmitOnBehalfPage';
import ServiceRequestDefinitionEditorPage from '../../../../../app/msp/service-requests/ServiceRequestDefinitionEditorPage';

const SAMPLE_LINK = {
  url: 'https://checkout.stripe.com/c/pay/cs_test_abc123',
  expiresAt: '2027-01-03T00:31:00.000Z',
};

function makeEditorData() {
  return {
    definitionId: 'def-1',
    lifecycleState: 'published',
    basics: {
      name: 'Appliance License Purchase',
      description: 'Buy a license',
      icon: 'key-round',
      categoryId: null,
      categoryName: null,
      sortOrder: 0,
      availableCategories: [],
    },
    linkage: { linkedServiceId: null, linkedServiceName: null },
    form: {
      schema: { fields: [{ key: 'tier', type: 'short-text', label: 'Tier', required: true }] },
    },
    execution: {
      executionProvider: 'license-order-stripe',
      executionConfig: {},
      formBehaviorProvider: 'basic',
      formBehaviorConfig: {},
      visibilityProvider: 'all-authenticated-client-users',
      visibilityConfig: {},
      audience: null,
      audienceMigratedFrom: null,
      availableExecutionProviders: [
        { key: 'license-order-stripe', displayName: 'License order (Stripe)', executionMode: 'workflow-only' },
      ],
      availableFormBehaviorProviders: [{ key: 'basic', displayName: 'Basic' }],
      availableVisibilityProviders: [{ key: 'all-authenticated-client-users', displayName: 'All users' }],
    },
    publish: {
      publishedVersionNumber: 1,
      publishedAt: '2027-01-01T12:00:00.000Z',
      draftUpdatedAt: '2027-01-01T12:00:00.000Z',
      hasUnpublishedChanges: false,
    },
  };
}

function makeSubmissionDetail(overrides: Record<string, unknown> = {}) {
  return {
    submission_id: 'sub-1',
    definition_version_id: 'ver-1',
    definition_version_number: 1,
    request_name: 'Appliance License Purchase',
    requester_user_id: 'user-1',
    requester_user_name: 'Buyer One',
    client_id: 'client-1',
    client_name: 'Acme Corp',
    contact_id: 'contact-1',
    contact_name: 'Buyer One',
    execution_status: 'awaiting_payment',
    created_ticket_id: null,
    created_ticket_display: null,
    workflow_execution_id: 'stripe_session_cs_test_abc123',
    execution_error_summary: null,
    submitted_at: '2027-01-02T00:00:00.000Z',
    submitted_payload: { tier: 'pro' },
    form_schema_snapshot: { fields: [] },
    lookup_labels: {},
    attachments: [],
    audit_events: [],
    ...overrides,
  };
}

describe('PaymentLinkActions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    cleanup();
  });

  it('renders expiry instructions, read-only URL, copy button, and safe external link', () => {
    render(<PaymentLinkActions paymentLink={SAMPLE_LINK} />);

    expect(
      screen.getByText(
        `Send this link to the customer. It can be used until FORMATTED(${SAMPLE_LINK.expiresAt}).`
      )
    ).toBeInTheDocument();

    const input = screen.getByLabelText('Payment link') as HTMLInputElement;
    expect(input).toHaveValue(SAMPLE_LINK.url);
    expect(input).toHaveAttribute('readonly');

    const openLink = screen.getByRole('link', { name: /Open payment page/i });
    expect(openLink).toHaveAttribute('href', SAMPLE_LINK.url);
    expect(openLink).toHaveAttribute('target', '_blank');
    expect(openLink).toHaveAttribute('rel', 'noopener noreferrer');
  });

  it('renders fallback instructions when expiresAt is null', () => {
    render(<PaymentLinkActions paymentLink={{ url: SAMPLE_LINK.url, expiresAt: null }} />);

    expect(screen.getByText('Send this link to the customer.')).toBeInTheDocument();
  });

  it('shows copied confirmation only when copyTextToClipboard returns true', async () => {
    mocks.copyTextToClipboard.mockResolvedValueOnce(true);
    render(<PaymentLinkActions paymentLink={SAMPLE_LINK} />);

    fireEvent.click(screen.getByRole('button', { name: /Copy payment link/i }));

    await waitFor(() => {
      expect(screen.getByRole('status')).toHaveTextContent('Payment link copied.');
    });
    expect(mocks.copyTextToClipboard).toHaveBeenCalledWith(SAMPLE_LINK.url);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('shows a failure notice and never claims copied when copyTextToClipboard returns false', async () => {
    mocks.copyTextToClipboard.mockResolvedValueOnce(false);
    render(<PaymentLinkActions paymentLink={SAMPLE_LINK} />);

    fireEvent.click(screen.getByRole('button', { name: /Copy payment link/i }));

    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent(
        'Could not copy the payment link. Select the link above and copy it manually.'
      );
    });
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });
});

describe('SubmitOnBehalfPage payment link confirmation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getContactsByClient.mockResolvedValue([{ contact_name_id: 'contact-1', full_name: 'Buyer One' }]);
    mocks.listOnBehalfCatalogAction.mockResolvedValue([
      { definitionId: 'def-1', title: 'Appliance License Purchase' },
    ]);
    mocks.getOnBehalfDefinitionFormAction.mockResolvedValue({
      form: {
        title: 'Appliance License Purchase',
        description: null,
        formSchema: { fields: [{ key: 'tier', type: 'short-text', label: 'Tier', required: true }] },
        initialValues: {},
        visibilityRules: [],
        equipmentItems: [],
      },
      lookupOptions: {},
      visibilityContext: { requesterUserId: null, clientId: 'client-1', contactId: 'contact-1' },
    });
  });

  afterEach(() => {
    cleanup();
  });

  async function renderAndSubmit(outcome: Record<string, unknown>) {
    mocks.submitOnBehalfServiceRequestAction.mockResolvedValueOnce(outcome);
    render(
      <SubmitOnBehalfPage
        canSubmit
        initialClientId="client-1"
        initialContactId="contact-1"
        initialDefinitionId="def-1"
      />
    );
    const submitBtn = await screen.findByRole('button', { name: 'Trigger submit' });
    fireEvent.click(submitBtn);
  }

  it('shows PaymentLinkActions when awaiting_payment returns a paymentLink', async () => {
    await renderAndSubmit({
      status: 'success',
      submissionId: 'sub-1',
      ticketId: null,
      replayed: false,
      executionStatus: 'awaiting_payment',
      paymentLink: SAMPLE_LINK,
    });

    expect(await screen.findByText('Request saved, waiting for payment')).toBeInTheDocument();
    expect(screen.getByLabelText('Payment link')).toHaveValue(SAMPLE_LINK.url);
    expect(screen.getByRole('button', { name: /Copy payment link/i })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Open payment page/i })).toHaveAttribute('href', SAMPLE_LINK.url);
  });

  it('shows fallback text when awaiting_payment returns paymentLink: null', async () => {
    await renderAndSubmit({
      status: 'success',
      submissionId: 'sub-1',
      ticketId: null,
      replayed: false,
      executionStatus: 'awaiting_payment',
      paymentLink: null,
    });

    expect(
      await screen.findByText(
        "The payment link could not be loaded. Open the request's submission to try again."
      )
    ).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Copy payment link/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /Open payment page/i })).not.toBeInTheDocument();
  });

  it('shows no payment link UI outside awaiting_payment', async () => {
    await renderAndSubmit({
      status: 'success',
      submissionId: 'sub-2',
      ticketId: 'ticket-1',
      replayed: false,
      executionStatus: 'succeeded',
      paymentLink: SAMPLE_LINK,
    });

    expect(await screen.findByText('Service request submitted')).toBeInTheDocument();
    expect(screen.queryByLabelText('Payment link')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Copy payment link/i })).not.toBeInTheDocument();
  });
});

describe('ServiceRequestDefinitionEditorPage submission detail payment link', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getServiceRequestDefinitionEditorDataAction.mockResolvedValue(makeEditorData());
    mocks.validateServiceRequestDefinitionForPublishAction.mockResolvedValue({ isValid: true, errors: [] });
    mocks.getServiceRequestTicketRoutingReferenceDataAction.mockResolvedValue({
      boards: [],
      priorities: [],
      users: [],
    });
    mocks.getServiceRequestTicketRoutingBoardDataAction.mockResolvedValue({
      statuses: [],
      categories: [],
      boardConfig: null,
    });
  });

  afterEach(() => {
    cleanup();
  });

  it('loads the payment link only on click, shows controls, and resets when switching submissions', async () => {
    const subAwaiting = makeSubmissionDetail({ submission_id: 'sub-awaiting', execution_status: 'awaiting_payment' });
    const subAwaiting2 = makeSubmissionDetail({
      submission_id: 'sub-awaiting-2',
      execution_status: 'awaiting_payment',
    });
    mocks.listServiceRequestDefinitionSubmissionsAction.mockResolvedValue([
      {
        submission_id: 'sub-awaiting',
        definition_version_id: 'ver-1',
        request_name: 'Order 1',
        execution_status: 'awaiting_payment',
        submitted_at: '2027-01-02T00:00:00.000Z',
      },
      {
        submission_id: 'sub-awaiting-2',
        definition_version_id: 'ver-1',
        request_name: 'Order 2',
        execution_status: 'awaiting_payment',
        submitted_at: '2027-01-02T01:00:00.000Z',
      },
    ]);
    mocks.getServiceRequestDefinitionSubmissionDetailAction.mockImplementation(
      async (_defId: string, subId: string) => (subId === 'sub-awaiting' ? subAwaiting : subAwaiting2)
    );
    mocks.getServiceRequestSubmissionPaymentLinkAction.mockResolvedValueOnce(SAMPLE_LINK);

    render(<ServiceRequestDefinitionEditorPage />);

    const detailButtons = await screen.findAllByRole('button', { name: 'editor.submissions.viewDetail' });
    fireEvent.click(detailButtons[0]);

    const getBtn = await screen.findByRole('button', { name: 'Get payment link' });
    expect(mocks.getServiceRequestSubmissionPaymentLinkAction).not.toHaveBeenCalled();

    fireEvent.click(getBtn);

    await waitFor(() => {
      expect(screen.getByLabelText('Payment link')).toHaveValue(SAMPLE_LINK.url);
    });
    expect(mocks.getServiceRequestSubmissionPaymentLinkAction).toHaveBeenCalledWith('def-1', 'sub-awaiting');

    // Switch to another awaiting_payment submission -> state resets to Get payment link
    fireEvent.click(detailButtons[1]);
    expect(await screen.findByRole('button', { name: 'Get payment link' })).toBeInTheDocument();
    expect(screen.queryByLabelText('Payment link')).not.toBeInTheDocument();
  });

  it('shows unavailable notice and allows retrying when the action returns null', async () => {
    const subAwaiting = makeSubmissionDetail({ submission_id: 'sub-null', execution_status: 'awaiting_payment' });
    mocks.listServiceRequestDefinitionSubmissionsAction.mockResolvedValue([
      {
        submission_id: 'sub-null',
        definition_version_id: 'ver-1',
        request_name: 'Order 1',
        execution_status: 'awaiting_payment',
        submitted_at: '2027-01-02T00:00:00.000Z',
      },
    ]);
    mocks.getServiceRequestDefinitionSubmissionDetailAction.mockResolvedValue(subAwaiting);
    mocks.getServiceRequestSubmissionPaymentLinkAction
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(SAMPLE_LINK);

    render(<ServiceRequestDefinitionEditorPage />);

    fireEvent.click(await screen.findByRole('button', { name: 'editor.submissions.viewDetail' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Get payment link' }));

    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent('The payment link is unavailable.');
    });

    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));

    await waitFor(() => {
      expect(screen.getByLabelText('Payment link')).toHaveValue(SAMPLE_LINK.url);
    });
    expect(mocks.getServiceRequestSubmissionPaymentLinkAction).toHaveBeenCalledTimes(2);
  });

  it('does not render a Payment link row outside awaiting_payment', async () => {
    const subSucceeded = makeSubmissionDetail({ submission_id: 'sub-done', execution_status: 'succeeded' });
    mocks.listServiceRequestDefinitionSubmissionsAction.mockResolvedValue([
      {
        submission_id: 'sub-done',
        definition_version_id: 'ver-1',
        request_name: 'Completed Order',
        execution_status: 'succeeded',
        submitted_at: '2027-01-02T00:00:00.000Z',
      },
    ]);
    mocks.getServiceRequestDefinitionSubmissionDetailAction.mockResolvedValue(subSucceeded);

    render(<ServiceRequestDefinitionEditorPage />);

    fireEvent.click(await screen.findByRole('button', { name: 'editor.submissions.viewDetail' }));
    expect(await screen.findByText('editor.submissions.detailTitle')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Get payment link' })).not.toBeInTheDocument();
    expect(screen.queryByText('editor.submissions.paymentLink')).not.toBeInTheDocument();
  });
});
