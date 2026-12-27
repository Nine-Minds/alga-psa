import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const SERVICE_ID = '11111111-1111-4111-8111-111111111111';
const APPROVER_ID = '22222222-2222-4222-8222-222222222222';
const TENANT_ID = '33333333-3333-4333-8333-333333333333';

const hoisted = vi.hoisted(() => ({
  domainReads: 0,
  portalDomains: [] as Array<{ tenant: string; domain: string; surface: string; status: string }>,
  inserted: [] as Array<{ table: string; row: Record<string, any> }>,
  sendNewAppointmentRequest: vi.fn(),
  sendAppointmentRequestReceived: vi.fn(),
}));

function makeTable(name: string, tenant: string) {
  const chain: any = {
    insert: async (row: Record<string, any>) => {
      hoisted.inserted.push({ table: name, row });
    },
    first: async () => (name === 'tenants' ? { tenant: TENANT_ID, client_name: 'Acme MSP', suspended_at: null } : undefined),
    where: () => chain,
    whereIn: () => chain,
    select: async () => {
      if (name === 'portal_domains') {
        hoisted.domainReads += 1;
        return hoisted.portalDomains.filter((row) => row.tenant === tenant);
      }
      return name === 'users'
        ? [{ user_id: APPROVER_ID, email: 'approver@example.test', first_name: 'Ann', last_name: 'Approver', timezone: 'UTC' }]
        : [];
    },
  };
  return chain;
}

vi.mock('@alga-psa/db', () => ({
  getTenantIdBySlug: vi.fn(),
  resolveEffectiveTimeZone: vi.fn(async () => 'UTC'),
  normalizeIanaTimeZone: vi.fn((tz: string | null) => tz || 'UTC'),
  tenantDb: vi.fn((_knex, tenant: string) => ({ table: (name: string) => makeTable(name, tenant) })),
}));
vi.mock('@/lib/db/db', () => ({ getConnection: vi.fn(async () => ({})) }));
vi.mock('@alga-psa/client-portal/services/availabilityService', () => ({
  getServicesForPublicBooking: vi.fn(async () => [
    { service_id: SERVICE_ID, service_name: 'Network Support', default_duration: 60 },
  ]),
}));
vi.mock('@alga-psa/scheduling/actions', () => ({
  getTenantSettings: vi.fn(async () => ({ contactEmail: 'help@example.test', contactPhone: '555-0100' })),
  formatDate: vi.fn(async (d: string) => d),
  formatTime: vi.fn(async (t: string) => t),
}));
vi.mock('@alga-psa/msp-composition/scheduling/appointmentApprovers', () => ({
  resolveAppointmentApproverUserIds: vi.fn(async () => [APPROVER_ID]),
}));
vi.mock('@alga-psa/email', () => ({
  SystemEmailService: {
    getInstance: () => ({
      sendNewAppointmentRequest: hoisted.sendNewAppointmentRequest,
      sendAppointmentRequestReceived: hoisted.sendAppointmentRequestReceived,
    }),
  },
}));
vi.mock('@alga-psa/core/logger', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

describe('public appointment-request route: staff approvalLink', () => {
  beforeEach(() => {
    vi.stubEnv('NEXT_PUBLIC_APP_URL', 'https://appointments.example.test/app');
    vi.stubEnv('NEXTAUTH_URL', 'https://canonical.example.test');
    hoisted.inserted.length = 0;
    hoisted.domainReads = 0;
    hoisted.sendNewAppointmentRequest.mockReset().mockResolvedValue({ success: true });
    hoisted.sendAppointmentRequestReceived.mockReset().mockResolvedValue({ success: true });
  });

  afterEach(() => vi.unstubAllEnvs());

  it.each([
    [null, 'active', false, false],
    ['both', 'active', true, true],
    ['msp', 'active', true, false],
    ['client_portal', 'active', false, true],
    ['both', 'disabled', false, false],
  ])('uses the right origins for a %s %s domain and keeps the request ID private', async (surface, status, staffVanity, portalVanity) => {
    hoisted.portalDomains = [
      { tenant: 'other-tenant', domain: 'other.example.test', surface: 'both', status: 'active' },
      ...(surface ? [{ tenant: TENANT_ID, domain: 'tenant.example.test', surface, status }] : []),
    ];
    const { POST } = await import('@/app/api/public/appointment-request/route');

    const req = new NextRequest('http://localhost/api/public/appointment-request', {
      method: 'POST',
      headers: { 'x-forwarded-for': '203.0.113.9' },
      body: JSON.stringify({
        tenant: TENANT_ID,
        name: 'Pat Public',
        email: 'pat@example.test',
        service_id: SERVICE_ID,
        requested_date: '2030-01-15',
        requested_time: '14:00',
      }),
    });

    const res = await POST(req);
    const bodyText = await res.text();
    expect(res.status).toBe(200);

    const insert = hoisted.inserted.find((i) => i.table === 'appointment_requests');
    expect(insert).toBeDefined();
    const id = insert!.row.appointment_request_id as string;
    expect(id).toBeTruthy();

    expect(hoisted.sendNewAppointmentRequest).toHaveBeenCalledTimes(1);
    expect(hoisted.domainReads).toBe(1);
    const [to, data] = hoisted.sendNewAppointmentRequest.mock.calls[0];
    expect(to).toBe('approver@example.test');
    expect(data.isAuthenticated).toBe(false);
    const approvalBase = staffVanity ? 'https://tenant.example.test' : 'https://appointments.example.test/app';
    const portalBase = portalVanity ? 'https://tenant.example.test' : 'https://appointments.example.test/app';
    expect(data.approvalLink).toBe(`${approvalBase}/msp/schedule?requestId=${id}`);
    expect(hoisted.sendAppointmentRequestReceived).toHaveBeenCalledWith(
      expect.objectContaining({ requesterEmail: 'pat@example.test', portalLink: portalBase }),
      { tenantId: TENANT_ID },
    );
    expect(data.approvalLink.endsWith(`?requestId=${id}`)).toBe(true);

    const parsed = JSON.parse(bodyText);
    expect(parsed.reference_number).toBeTruthy();
    expect(bodyText).not.toContain(id);
  });
});
