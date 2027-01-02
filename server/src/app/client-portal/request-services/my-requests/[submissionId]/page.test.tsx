/**
 * @vitest-environment jsdom
 */
import React from 'react';
import { cleanup, render, screen, within } from '@testing-library/react';
import '@testing-library/jest-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import MyRequestDetailPage from './page';

const getMyServiceRequestSubmissionDetailAction = vi.fn();
const notFound = vi.fn();
const getLinkedTicket = vi.fn();

vi.mock('./ServiceRequestConversation', () => ({
  ServiceRequestConversation: () => <h2>Conversation</h2>,
}));

vi.mock('next/link', () => ({
  default: ({
    children,
    href,
    ...props
  }: React.AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }) => (
    <a href={href} {...props}>
      {children}
    </a>
  ),
}));

// BackNav reads useRouter/useSearchParams; without them the page throws before
// any of the copy below is rendered.
vi.mock('next/navigation', () => ({
  notFound: () => notFound(),
  useRouter: () => ({ push: vi.fn(), back: vi.fn(), replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));

vi.mock('../actions', () => ({
  getMyServiceRequestLinkedTicketAction: (...args: unknown[]) => getLinkedTicket(...args),
  getMyServiceRequestSubmissionDetailAction: (...args: unknown[]) =>
    getMyServiceRequestSubmissionDetailAction(...args),
}));

describe('MyRequestDetailPage', () => {
  beforeEach(() => {
    getMyServiceRequestSubmissionDetailAction.mockReset();
    notFound.mockReset();
    getLinkedTicket.mockReset().mockResolvedValue(null);
  });

  afterEach(() => {
    cleanup();
  });

  it('renders a readable request whose execution status and outcome events are hidden', async () => {
    getMyServiceRequestSubmissionDetailAction.mockResolvedValue({
      submission_id: 'masked-request',
      request_name: 'Readable request with hidden status',
      submitted_payload: {},
      submitted_at: '2026-12-21T14:30:00.000Z',
      form_schema_snapshot: { fields: [] },
      audit_events: [{ audit_id: 'created', operation: 'service_request_submission_created', timestamp: '2026-12-21T14:30:00.000Z' }],
      attachments: [],
    });
    render(await MyRequestDetailPage({ params: Promise.resolve({ submissionId: 'masked-request' }) }));
    expect(screen.getByRole('heading', { name: 'Readable request with hidden status' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'History' })).toBeInTheDocument();
    expect(screen.getByText('Request submitted')).toBeInTheDocument();
    expect(screen.queryByText(/pending|failed|cancelled/i)).not.toBeInTheDocument();
  });

  it('omits the history section when history is withheld', async () => {
    getMyServiceRequestSubmissionDetailAction.mockResolvedValue({
      submission_id: 'withheld-history',
      request_name: 'Readable request with withheld history',
      submitted_payload: {},
      form_schema_snapshot: { fields: [] },
    });
    render(await MyRequestDetailPage({ params: Promise.resolve({ submissionId: 'withheld-history' }) }));

    expect(screen.getByRole('heading', { name: 'Readable request with withheld history' })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'History' })).not.toBeInTheDocument();
    expect(screen.queryByText('Request submitted')).not.toBeInTheDocument();
    expect(screen.queryByText('No history recorded yet.')).not.toBeInTheDocument();
  });

  it('renders snapshot-aware answers and linked ticket references for submission history detail', async () => {
    getMyServiceRequestSubmissionDetailAction.mockResolvedValue({
      submission_id: 'submission-1',
      request_name: 'Access Request',
      submitted_payload: {
        access_level: 'standard',
        needs_manager_approval: true,
      },
      execution_status: 'succeeded',
      created_ticket_id: 'ticket-123',
      ticket_number: '100150',
      submitted_at: '2026-03-29T14:30:00.000Z',
      form_schema_snapshot: {
        fields: [
          {
            key: 'access_level',
            label: 'Access Level',
            type: 'select',
            options: [
              { value: 'standard', label: 'Standard Access' },
              { value: 'admin', label: 'Admin Access' },
            ],
          },
          {
            key: 'needs_manager_approval',
            label: 'Manager Approval Required',
            type: 'checkbox',
          },
          {
            key: 'supporting_quote',
            label: 'Supporting Quote',
            type: 'file-upload',
          },
        ],
      },
      audit_events: [],
      attachments: [
        {
          submission_attachment_id: 'attachment-1',
          field_key: 'supporting_quote',
          file_name: 'quote.pdf',
          mime_type: 'application/pdf',
        },
      ],
    });

    getLinkedTicket.mockResolvedValue({ ticket: { ticket_id: 'ticket-123' }, can_view_ticket_link: true });
    render(
      await MyRequestDetailPage({
        params: Promise.resolve({ submissionId: 'submission-1' }),
      })
    );

    expect(screen.getByText('Standard Access')).toBeInTheDocument();
    expect(screen.getByText('Yes')).toBeInTheDocument();
    const submittedAnswersSection = screen
      .getByRole('heading', { name: 'Submitted answers' })
      .closest('section');
    expect(submittedAnswersSection).not.toBeNull();
    expect(within(submittedAnswersSection as HTMLElement).getByText('quote.pdf')).toBeInTheDocument();

    expect(screen.getByRole('heading', { name: 'History' })).toBeInTheDocument();
    expect(screen.getByText('No history recorded yet.')).toBeInTheDocument();
    const ticketLink = screen.getByRole('link', { name: '#100150' });
    expect(ticketLink).toHaveAttribute('href', '/client-portal/tickets/ticket-123');
    expect(screen.queryByText('submission-1')).not.toBeInTheDocument();
    expect(screen.queryByText('ticket-123')).not.toBeInTheDocument();
  });

  it('shows requester and current status with an inline conversation on a hidden board', async () => {
    getMyServiceRequestSubmissionDetailAction.mockResolvedValue({
      submission_id: 'hidden-request',
      request_name: 'Access request',
      requester_name: 'Casey Client',
      created_ticket_id: 'hidden-ticket',
      ticket_number: '3688',
      execution_status: 'succeeded',
      ticket_status_name: 'Waiting for review',
      ticket_updated_at: '2026-12-22T14:30:00.000Z',
    });
    getLinkedTicket.mockResolvedValue({ ticket: { ticket_id: 'hidden-ticket' }, can_view_ticket_link: false });
    render(await MyRequestDetailPage({ params: Promise.resolve({ submissionId: 'hidden-request' }) }));
    expect(screen.getByText('Requested by Casey Client')).toBeInTheDocument();
    // The record header and the status section both badge the current status.
    expect(screen.getAllByText('Waiting for review')).toHaveLength(2);
    expect(screen.getByText(/Last updated/)).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Conversation' })).toBeInTheDocument();
    expect(screen.getByText('#3688')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: '#3688' })).not.toBeInTheDocument();
  });

  it('falls back to a "View ticket" link when the ticket number did not resolve', async () => {
    getMyServiceRequestSubmissionDetailAction.mockResolvedValue({
      submission_id: 'submission-1',
      definition_id: 'definition-1',
      definition_version_id: 'version-1',
      definition_version_number: 1,
      request_name: 'Access Request',
      submitted_payload: {},
      execution_status: 'succeeded',
      execution_error_summary: null,
      created_ticket_id: 'ticket-123',
      ticket_number: null,
      workflow_execution_id: null,
      submitted_at: '2026-03-29T14:30:00.000Z',
      form_schema_snapshot: { fields: [] },
      audit_events: [],
      attachments: [],
    });

    getLinkedTicket.mockResolvedValue({ ticket: { ticket_id: 'ticket-123' }, can_view_ticket_link: true });
    render(
      await MyRequestDetailPage({
        params: Promise.resolve({ submissionId: 'submission-1' }),
      })
    );

    const ticketLink = screen.getByRole('link', { name: /view ticket/i });
    expect(ticketLink).toHaveAttribute('href', '/client-portal/tickets/ticket-123');
    expect(screen.queryByText('ticket-123')).not.toBeInTheDocument();
  });

  it('shows Last updated on a non-ticket submission once updated_at is later than submitted_at', async () => {
    getMyServiceRequestSubmissionDetailAction.mockResolvedValue({
      submission_id: 'license-order-1',
      request_name: 'Appliance Pro License',
      submitted_payload: {},
      execution_status: 'succeeded',
      created_ticket_id: null,
      submitted_at: '2026-12-21T10:00:00.000Z',
      updated_at: '2026-12-22T15:30:00.000Z',
      form_schema_snapshot: { fields: [] },
      audit_events: [],
      attachments: [],
    });

    render(await MyRequestDetailPage({ params: Promise.resolve({ submissionId: 'license-order-1' }) }));

    expect(screen.getByText(/Last updated/)).toBeInTheDocument();
  });

  it('omits Last updated on an unchanged non-ticket submission when updated_at matches submitted_at', async () => {
    getMyServiceRequestSubmissionDetailAction.mockResolvedValue({
      submission_id: 'store-only-1',
      request_name: 'Store-only Request',
      submitted_payload: {},
      execution_status: 'succeeded',
      created_ticket_id: null,
      submitted_at: '2026-12-21T10:00:00.000Z',
      updated_at: '2026-12-21T10:00:00.000Z',
      form_schema_snapshot: { fields: [] },
      audit_events: [],
      attachments: [],
    });

    render(await MyRequestDetailPage({ params: Promise.resolve({ submissionId: 'store-only-1' }) }));

    expect(screen.queryByText(/Last updated/)).not.toBeInTheDocument();
  });

  it('uses the latest of ticket_updated_at, updated_at, and submitted_at for Last updated', async () => {
    const laterUpdate = '2026-12-24T12:45:00.000Z';
    const expected = new Intl.DateTimeFormat('en', { dateStyle: 'medium', timeStyle: 'short' }).format(
      new Date(laterUpdate)
    );
    getMyServiceRequestSubmissionDetailAction.mockResolvedValue({
      submission_id: 'ticket-cancelled-1',
      request_name: 'Cancelled Request',
      submitted_payload: {},
      execution_status: 'cancelled',
      created_ticket_id: 'ticket-1',
      ticket_number: '100',
      submitted_at: '2026-12-21T10:00:00.000Z',
      ticket_updated_at: '2026-12-22T09:15:00.000Z',
      updated_at: laterUpdate,
      form_schema_snapshot: { fields: [] },
      audit_events: [],
      attachments: [],
    });

    render(await MyRequestDetailPage({ params: Promise.resolve({ submissionId: 'ticket-cancelled-1' }) }));

    expect(screen.getByText((text) => text.includes('Last updated') && text.includes(expected))).toBeInTheDocument();
  });
});
