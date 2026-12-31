/**
 * @vitest-environment jsdom
 */
import React from 'react';
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import EmailLogsClient from 'server/src/app/msp/email-logs/EmailLogsClient';
import { EMAIL_LOG_START } from 'server/src/app/msp/email-logs/emailLogList';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn() }),
  useSearchParams: () => new URLSearchParams(window.location.search),
}));

vi.mock('@alga-psa/email/actions', () => ({
  getEmailLogs: vi.fn(),
  getEmailLogMetrics: vi.fn(),
}));

vi.mock('@alga-psa/ui/components/Card', () => ({
  Card: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

vi.mock('@alga-psa/ui/components/Input', () => ({
  Input: ({ containerClassName, ...props }: any) => <input {...props} />,
}));

vi.mock('@alga-psa/ui/components/Button', () => ({
  Button: ({ children, onClick, id, ...props }: any) => (
    <button data-automation-id={id} onClick={onClick} {...props}>
      {children}
    </button>
  ),
}));

vi.mock('@alga-psa/ui/components/DatePicker', () => ({
  // The real DatePicker is a Radix popover + calendar, which fireEvent.change
  // cannot drive. Render it as a native date input while preserving the
  // Date-based onChange contract: (date: Date | undefined) => void.
  DatePicker: ({ value, onChange, id, placeholder, label, clearable, displayFormat, minDate, maxDate, collapsible, ...props }: any) => {
    const toDateString = (d: Date) =>
      `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    return (
      <input
        id={id}
        type="date"
        placeholder={placeholder}
        value={value instanceof Date ? toDateString(value) : ''}
        onChange={(e) => onChange?.(e.target.value ? new Date(`${e.target.value}T00:00:00`) : undefined)}
        {...props}
      />
    );
  },
}));

vi.mock('@alga-psa/ui/components/CustomSelect', () => ({
  default: ({ id, value, options, onValueChange }: any) => (
    <select id={id} value={value ?? ''} onChange={(event) => onValueChange(event.target.value)}>
      {options.map((option: any) => <option key={option.value} value={option.value}>{option.label}</option>)}
    </select>
  ),
}));

vi.mock('@alga-psa/ui/components/Dialog', () => ({
  Dialog: ({ isOpen, children }: any) => (isOpen ? <div data-testid="dialog">{children}</div> : null),
  DialogHeader: ({ children }: any) => <div>{children}</div>,
  DialogContent: ({ children }: any) => <div>{children}</div>,
  DialogFooter: ({ children }: any) => <div>{children}</div>,
}));

vi.mock('@alga-psa/ui/components/DataTable', () => ({
  DataTable: ({ data, columns, currentPage, onPageChange, onRowClick }: any) => (
    <div>
      <div data-testid="current-page">{currentPage}</div>
      <button onClick={() => onPageChange?.(2)}>Page 2</button>
      <button onClick={() => onPageChange?.(3)}>Page 3</button>
      <table>
        <tbody>
          {data.map((row: any, idx: number) => (
            <tr key={row.id ?? idx} onClick={() => onRowClick?.(row)}>
              {columns.map((col: any, colIdx: number) => {
                const value = row[col.dataIndex];
                const cell = col.render ? col.render(value, row, idx) : String(value ?? '');
                return <td key={colIdx}>{cell}</td>;
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  ),
}));

import { getEmailLogs } from '@alga-psa/email/actions';

const getEmailLogsMock = vi.mocked(getEmailLogs);

describe('EmailLogsClient', () => {
  afterEach(() => cleanup());

  beforeEach(() => {
    window.history.replaceState(null, '', '/msp/email-logs');
    getEmailLogsMock.mockReset();
    getEmailLogsMock.mockResolvedValue({
      data: [],
      total: 150,
      page: 1,
      pageSize: 50,
      totalPages: 3,
    } as any);
  });

  it('renders metrics cards', () => {
    render(
      <EmailLogsClient
        title="Email logs"
        initialMetrics={{ total: 10, failed: 2, today: 3, failedRate: 0.2 }}
        initialLogs={{ rows: [], total: 0, query: EMAIL_LOG_START }}
      />
    );

    // The component renders i18n keys via useTranslation; the shared test setup
    // mocks `t` to return the key when no defaultValue is supplied.
    expect(screen.getByText('emailLogs.metrics.totalSent')).toBeTruthy();
    expect(screen.getByText('10')).toBeTruthy();
    expect(screen.getByText('emailLogs.metrics.failedRate')).toBeTruthy();
    expect(screen.getByText('20%')).toBeTruthy();
    expect(screen.getByText('emailLogs.metrics.today')).toBeTruthy();
    expect(screen.getByText('3')).toBeTruthy();
  });

  it('updates results when status filter changes', async () => {
    const user = userEvent.setup();

    render(
      <EmailLogsClient
        title="Email logs"
        initialMetrics={{ total: 0, failed: 0, today: 0, failedRate: 0 }}
        initialLogs={{ rows: [], total: 0, query: EMAIL_LOG_START }}
      />
    );

    await user.selectOptions(screen.getByRole('combobox'), 'failed');

    await waitFor(() => {
      const lastCall = getEmailLogsMock.mock.calls.at(-1)?.[0] as any;
      expect(lastCall.status).toBe('failed');
    });
  });

  it('keeps the requested page active without refetching page 1', async () => {
    const user = userEvent.setup();

    render(
      <EmailLogsClient
        title="Email logs"
        initialMetrics={{ total: 0, failed: 0, today: 0, failedRate: 0 }}
        initialLogs={{ rows: [], total: 150, query: EMAIL_LOG_START }}
      />
    );

    await user.click(screen.getByRole('button', { name: 'Page 2' }));

    await waitFor(() => {
      expect(getEmailLogsMock).toHaveBeenCalledTimes(1);
      expect(getEmailLogsMock).toHaveBeenLastCalledWith(expect.objectContaining({ page: 2 }));
    });

    await new Promise((resolve) => setTimeout(resolve, 350));

    expect(screen.getByTestId('current-page').textContent).toBe('2');
    expect(getEmailLogsMock).toHaveBeenCalledTimes(1);
  });

  it('opens with the filters of its address', async () => {
    window.history.replaceState(null, '', '/msp/email-logs?search=alice&status=failed&page=2');
    render(
      <EmailLogsClient
        title="Email logs"
        initialMetrics={{ total: 0, failed: 0, today: 0, failedRate: 0 }}
        initialLogs={{ rows: [], total: 150, query: EMAIL_LOG_START }}
      />
    );

    // The rows of the server were loaded for another query, so the list loads its own.
    await waitFor(() => expect(getEmailLogsMock).toHaveBeenLastCalledWith(expect.objectContaining({
      recipientEmail: 'alice',
      status: 'failed',
      page: 2,
    })));
    expect((screen.getByPlaceholderText('emailLogs.filters.recipientPlaceholder') as HTMLInputElement).value).toBe('alice');
  });

  it('ignores a stale page response that resolves after the latest request', async () => {
    let resolvePage2: (value: any) => void = () => undefined;
    let resolvePage3: (value: any) => void = () => undefined;
    const page2Result = new Promise((resolve) => { resolvePage2 = resolve; });
    const page3Result = new Promise((resolve) => { resolvePage3 = resolve; });

    getEmailLogsMock.mockImplementation(({ page }: any) => {
      if (page === 2) return page2Result as any;
      if (page === 3) return page3Result as any;
      throw new Error(`Unexpected page ${page}`);
    });

    render(
      <EmailLogsClient
        title="Email logs"
        initialMetrics={{ total: 0, failed: 0, today: 0, failedRate: 0 }}
        initialLogs={{ rows: [], total: 150, query: EMAIL_LOG_START }}
      />
    );

    fireEvent.click(screen.getByRole('button', { name: 'Page 2' }));
    await waitFor(() => expect(getEmailLogsMock).toHaveBeenCalledWith(expect.objectContaining({ page: 2 })));

    fireEvent.click(screen.getByRole('button', { name: 'Page 3' }));
    await waitFor(() => expect(getEmailLogsMock).toHaveBeenCalledWith(expect.objectContaining({ page: 3 })));

    resolvePage3({
      data: [{ id: 3, subject: 'Newest page', sent_at: '2026-01-03T00:00:00Z', status: 'sent' }],
      total: 150,
      page: 3,
      pageSize: 50,
      totalPages: 3,
    });
    await waitFor(() => expect(screen.getByText('Newest page')).toBeTruthy());

    await act(async () => {
      resolvePage2({
        data: [{ id: 2, subject: 'Stale page', sent_at: '2026-01-02T00:00:00Z', status: 'sent' }],
        total: 150,
        page: 2,
        pageSize: 50,
        totalPages: 3,
      });
      await page2Result;
    });

    expect(screen.queryByText('Stale page')).toBeNull();
    expect(screen.getByText('Newest page')).toBeTruthy();
  });

  it('updates results when date range filter changes', async () => {
    getEmailLogsMock.mockResolvedValueOnce({
      data: [
        {
          id: 1,
          sent_at: '2026-01-01T00:00:00Z',
          ticket_number: '123',
          to_addresses: ['to@example.com'],
          subject: 'Filtered',
          status: 'sent',
          provider_type: 'test',
          provider_id: 'p',
          message_id: 'm1',
          from_address: 'from@example.com',
          metadata: {},
        },
      ],
      total: 1,
      page: 1,
      pageSize: 50,
      totalPages: 1,
    } as any);

    render(
      <EmailLogsClient
        title="Email logs"
        initialMetrics={{ total: 0, failed: 0, today: 0, failedRate: 0 }}
        initialLogs={{ rows: [], total: 0, query: EMAIL_LOG_START }}
      />
    );

    const start = document.querySelector('#email-logs-filter-start-date') as HTMLInputElement;
    fireEvent.change(start, { target: { value: '2026-01-01' } });

    await waitFor(() => {
      expect(screen.getByText('Filtered')).toBeTruthy();
    });

    const lastCall = getEmailLogsMock.mock.calls.at(-1)?.[0] as any;
    expect(lastCall.startDate).toBe('2026-01-01');
  });

  it('updates results when recipient search changes', async () => {
    getEmailLogsMock.mockResolvedValueOnce({
      data: [
        {
          id: 1,
          sent_at: '2026-01-01T00:00:00Z',
          ticket_number: '123',
          to_addresses: ['alice@example.com'],
          subject: 'Recipient filtered',
          status: 'sent',
          provider_type: 'test',
          provider_id: 'p',
          message_id: 'm1',
          from_address: 'from@example.com',
          metadata: {},
        },
      ],
      total: 1,
      page: 1,
      pageSize: 50,
      totalPages: 1,
    } as any);

    render(
      <EmailLogsClient
        title="Email logs"
        initialMetrics={{ total: 0, failed: 0, today: 0, failedRate: 0 }}
        initialLogs={{ rows: [], total: 0, query: EMAIL_LOG_START }}
      />
    );

    fireEvent.change(screen.getByPlaceholderText('emailLogs.filters.recipientPlaceholder'), { target: { value: 'alice' } });

    await waitFor(() => {
      const lastCall = getEmailLogsMock.mock.calls.at(-1)?.[0] as any;
      expect(lastCall.recipientEmail).toBe('alice');
    });

    await waitFor(() => {
      expect(screen.getByText('Recipient filtered')).toBeTruthy();
    });
  });

  it('updates results when ticket filter changes', async () => {
    getEmailLogsMock.mockResolvedValueOnce({
      data: [
        {
          id: 1,
          sent_at: '2026-01-01T00:00:00Z',
          ticket_number: '123',
          to_addresses: ['to@example.com'],
          subject: 'Ticket filtered',
          status: 'sent',
          provider_type: 'test',
          provider_id: 'p',
          message_id: 'm1',
          from_address: 'from@example.com',
          metadata: {},
        },
      ],
      total: 1,
      page: 1,
      pageSize: 50,
      totalPages: 1,
    } as any);

    render(
      <EmailLogsClient
        title="Email logs"
        initialMetrics={{ total: 0, failed: 0, today: 0, failedRate: 0 }}
        initialLogs={{ rows: [], total: 0, query: EMAIL_LOG_START }}
      />
    );

    fireEvent.change(screen.getByPlaceholderText('emailLogs.filters.ticket'), { target: { value: '123' } });

    await waitFor(() => {
      const lastCall = getEmailLogsMock.mock.calls.at(-1)?.[0] as any;
      expect(lastCall.ticketNumber).toBe('123');
    });

    await waitFor(() => {
      expect(screen.getByText('Ticket filtered')).toBeTruthy();
    });
  });

  it('opens detail dialog when a row is clicked', async () => {
    const user = userEvent.setup();

    getEmailLogsMock.mockResolvedValue({
      total: 1,
      page: 1,
      pageSize: 50,
      totalPages: 1,
      data: [
        {
          id: 1,
          sent_at: '2026-01-01T00:00:00Z',
          ticket_number: '123',
          to_addresses: ['to@example.com'],
          subject: 'Hello',
          status: 'sent',
          provider_type: 'test',
          provider_id: 'p',
          message_id: 'm1',
          from_address: 'from@example.com',
          error_message: 'Boom',
          metadata: { ok: true },
        },
      ] as any,
    } as any);

    render(
      <EmailLogsClient
        title="Email logs"
        initialMetrics={{ total: 1, failed: 0, today: 1, failedRate: 0 }}
        initialLogs={{
          total: 1,
          query: EMAIL_LOG_START,
          rows: [
            {
              id: 1,
              sent_at: '2026-01-01T00:00:00Z',
              ticket_number: '123',
              to_addresses: ['to@example.com'],
              subject: 'Hello',
              status: 'sent',
              provider_type: 'test',
              provider_id: 'p',
              message_id: 'm1',
              from_address: 'from@example.com',
              error_message: 'Boom',
              metadata: { ok: true },
            },
          ] as any,
        }}
      />
    );

    await screen.findByText('Hello');
    await user.click(screen.getByText('Hello'));

    await waitFor(() => {
      expect(screen.getByTestId('dialog')).toBeTruthy();
    });

    const dialog = screen.getByTestId('dialog');
    expect(within(dialog).getByText('emailLogs.detail.sentAt')).toBeTruthy();
    expect(within(dialog).getByText('emailLogs.detail.status')).toBeTruthy();
    expect(within(dialog).getByText('emailLogs.detail.provider')).toBeTruthy();
    expect(within(dialog).getByText('emailLogs.detail.messageId')).toBeTruthy();
    expect(within(dialog).getByText('emailLogs.detail.to')).toBeTruthy();
    expect(within(dialog).getByText('emailLogs.detail.from')).toBeTruthy();
    expect(within(dialog).getByText('emailLogs.detail.error')).toBeTruthy();
    expect(within(dialog).getByText('emailLogs.detail.metadata')).toBeTruthy();

    expect(within(dialog).getByText(/test \(p\)/i)).toBeTruthy();
    expect(within(dialog).getByText('m1')).toBeTruthy();
    expect(within(dialog).getByText('to@example.com')).toBeTruthy();
    expect(within(dialog).getByText('from@example.com')).toBeTruthy();
    expect(within(dialog).getByText('Boom')).toBeTruthy();
    expect(within(dialog).getByText(/"ok": true/)).toBeTruthy();
  });
});
