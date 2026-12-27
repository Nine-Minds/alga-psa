// @vitest-environment jsdom

import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { ClientDashboard } from './ClientDashboard';
import type { DashboardMetrics } from '../../actions/client-portal-actions/dashboard';

const fetchMetrics = vi.hoisted(() => vi.fn<() => Promise<DashboardMetrics>>());
vi.mock('@alga-psa/client-portal/actions', () => ({
  getDashboardMetrics: fetchMetrics,
  getRecentActivity: async () => [
    { type: 'ticket', name: 'Ticket progress', description: 'Ticket updated', timestamp: '2026-12-01T10:00:00Z' },
    { type: 'invoice', name: 'INV-0123', description: 'Invoice posted', timestamp: '2026-12-01T11:00:00Z' },
    { type: 'quote', name: 'Q-0123', description: 'Quote sent', timestamp: '2026-12-01T12:00:00Z' },
  ],
  listClientAssets: async () => null,
}));
vi.mock('@alga-psa/user-composition/actions', () => ({ getCurrentUser: async () => ({ first_name: 'Test' }) }));
vi.mock('@alga-psa/tenancy/components', () => ({ useBranding: () => ({ branding: null }) }));
vi.mock('../appointments/RequestAppointmentModal', () => ({ RequestAppointmentModal: () => null }));
vi.mock('../tickets/ClientAddTicket', () => ({ ClientAddTicket: () => null }));
vi.mock('./PrepaidHoursCard', () => ({ PrepaidHoursCard: () => <div>Prepaid hours</div> }));
vi.mock('@alga-psa/ui/lib/i18n/client', () => {
  const translate = (key: string, fallback?: string | { defaultValue?: string }) =>
    (typeof fallback === 'string' ? fallback : fallback?.defaultValue) ?? key;
  return {
    useTranslation: () => ({ t: translate, i18n: { language: 'en' } }),
    useFormatters: () => ({ formatDate: () => 'December 1' }),
  };
});

describe('portal financial dashboard capability', () => {
  it.each([false, true])('T018 uses billing capability %s for financial activity and the prepaid widget', async (canReadBilling) => {
    fetchMetrics.mockResolvedValue({
      canReadBilling, openTickets: 2, activeProjects: 3, activeAssets: 4, serviceRequests: 5,
      ...(canReadBilling ? { pendingInvoices: 1 } : {}),
    });

    render(<ClientDashboard appointmentsEnabled={false} />);
    expect(await screen.findByText('Ticket updated')).toBeInTheDocument();
    expect(screen.getByText('dashboard.metrics.openTickets')).toBeInTheDocument();
    expect(screen.getByText('dashboard.metrics.activeProjects')).toBeInTheDocument();
    expect(screen.getByText('Your devices')).toBeInTheDocument();
    expect(Boolean(screen.queryByText('Invoice posted'))).toBe(canReadBilling);
    expect(Boolean(screen.queryByText('Quote sent'))).toBe(canReadBilling);
    expect(Boolean(screen.queryByText('Prepaid hours'))).toBe(canReadBilling);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });
});
