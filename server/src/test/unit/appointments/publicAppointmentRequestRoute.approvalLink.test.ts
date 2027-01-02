import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import middleware from 'server/src/middleware';
import { POST } from '@/app/api/public/appointment-request/route';

const BOOKING_PATH = '/api/public/appointment-request';
const SERVICE_ID = '11111111-1111-4111-8111-111111111111';
const APPROVER_ID = '22222222-2222-4222-8222-222222222222';
const TENANT_ID = 'ac5ff8b7-07c7-410f-afb2-6b2311734f13';
const CANONICAL_ORIGIN = 'http://canonical.example.test:3000';
const CUSTOM_DOMAIN = 'helpdesk-review.example.test';
const TECHNICIAN_EMAIL = 'approver@example.test';
const REQUESTER_EMAIL = 'pat@example.test';
const SERVICES = [
  { service_id: SERVICE_ID, service_name: 'Network Support', 'avs.allow_without_contract': true },
].map(service => ({ ...service, 'avs.setting_type': 'service_rules', config_json: { default_duration: 60 } }));

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { getTemplate: technicianTemplate } = require('../../../../migrations/utils/templates/email/appointments/newAppointmentRequest.cjs');

const hoisted = vi.hoisted(() => ({
  domainReads: 0,
  portalDomains: [] as Array<{ tenant: string; domain: string; surface: string; status: string }>,
  inserted: [] as Array<{ table: string; row: Record<string, unknown> }>,
  sendEmail: vi.fn(),
}));

function makeTable(name: string, tenant: string) {
  let criteria: Record<string, unknown> = {};
  if (name === 'availability_settings as avs') {
    const query = {
      where: (filter: Record<string, unknown>) => {
        criteria = filter;
        return query;
      },
      select: () => query,
      distinct: () => Promise.resolve(SERVICES.filter(service =>
        tenant === TENANT_ID && Object.entries(criteria).every(([column, value]) =>
          service[column as keyof typeof service] === value,
        ),
      )),
    };
    return query;
  }

  const chain = {
    insert: async (row: Record<string, unknown>) => {
      hoisted.inserted.push({ table: name, row });
    },
    first: async () => {
      if (name === 'tenants' && tenant === TENANT_ID) {
        return { tenant: TENANT_ID, client_name: 'Acme MSP', suspended_at: null };
      }
      // The bundled confirmation template omits portalLink. Exercise the
      // supplied link through a tenant template that uses that variable.
      if (name === 'tenant_email_templates' && criteria.name === 'appointment-request-received') {
        return {
          subject: 'Appointment request received',
          html_content: '<a href="{{portalLink}}">Visit portal</a>',
          text_content: 'Visit portal: {{portalLink}}',
        };
      }
      if (name === 'system_email_templates' && criteria.name === 'new-appointment-request') {
        const { subject, htmlContent, textContent } = technicianTemplate().translations.find(
          (translation: { language: string }) => translation.language === 'en',
        );
        return { subject, html_content: htmlContent, text_content: textContent };
      }
    },
    where: (filter: unknown) => {
      if (filter && typeof filter === 'object') criteria = { ...criteria, ...filter };
      return chain;
    },
    whereIn: () => chain,
    select: async () => {
      if (name === 'portal_domains') {
        hoisted.domainReads += 1;
        return hoisted.portalDomains.filter((row) => row.tenant === tenant);
      }
      return name === 'users'
        ? [{ user_id: APPROVER_ID, email: TECHNICIAN_EMAIL, first_name: 'Ann', last_name: 'Approver', timezone: 'UTC' }]
        : [];
    },
  };
  return chain;
}

vi.mock('@/lib/portal-domains/hostSurface', () => ({
  resolveHostSurface: async (hostname: string) => hoisted.portalDomains.find(
    (domain) => domain.domain === hostname && domain.status === 'active',
  )?.surface ?? null,
}));

vi.mock('server/src/app/api/auth/[...nextauth]/edge-auth', () => ({ auth: (handler: unknown) => handler }));
vi.mock('@alga-psa/db', () => ({
  getConnection: vi.fn(async () => ({})),
  getTenantIdBySlug: vi.fn(),
  createTenantKnex: vi.fn(async () => ({ knex: {} })),
  runWithTenant: (_tenant: string, callback: () => unknown) => callback(),
  resolveEffectiveTimeZone: vi.fn(async () => 'UTC'),
  normalizeIanaTimeZone: vi.fn((tz: string | null) => tz || 'UTC'),
  tenantDb: vi.fn((_knex, tenant: string) => ({
    table: (name: string) => makeTable(name, tenant),
    tenantJoin: vi.fn(),
  })),
}));
vi.mock('@/lib/db/db', () => ({ getConnection: vi.fn(async () => ({})) }));
vi.mock('@alga-psa/scheduling/actions', () => ({
  getTenantSettings: vi.fn(async () => ({ contactEmail: 'help@example.test', contactPhone: '555-0100' })),
  formatDate: vi.fn(async (d: string) => d),
  formatTime: vi.fn(async (t: string) => t),
}));
vi.mock('@alga-psa/msp-composition/scheduling/appointmentApprovers', () => ({
  resolveAppointmentApproverUserIds: vi.fn(async () => [APPROVER_ID]),
}));
vi.mock('@alga-psa/email', async () => ({
  ...await import('../../../../../packages/email/src/system/SystemEmailService'),
}));
vi.mock('../../../../../packages/email/src/emailLocaleResolver', () => ({
  resolveEmailLocale: vi.fn(async () => 'en'),
}));
vi.mock('../../../../../packages/email/src/system/SystemEmailProviderFactory', () => ({
  SystemEmailProviderFactory: {
    getConfigFingerprint: () => 'public-booking-test',
    createProvider: async () => ({ providerId: 'test', providerType: 'smtp', sendEmail: hoisted.sendEmail }),
  },
}));
vi.mock('../../../../../packages/email/src/TenantEmailService', () => ({
  TenantEmailService: { getInstance: () => ({ isConfigured: async () => true, sendEmail: hoisted.sendEmail }) },
}));
vi.mock('@alga-psa/core/logger', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const runMiddleware = middleware as unknown as (request: NextRequest) => Promise<Response>;

async function signedOutRedirect(destination: URL, proxyHeaders?: Record<string, string>) {
  // Auth.js rewrites nextUrl to NEXTAUTH_URL. The proxy headers still describe
  // the URL the recipient opened from the email.
  const request = new NextRequest(new URL(destination.pathname + destination.search, CANONICAL_ORIGIN), {
    headers: { host: destination.host, 'x-forwarded-proto': destination.protocol.slice(0, -1), ...proxyHeaders },
  });
  const response = await runMiddleware(Object.assign(request, { auth: null }));
  expect(response.status).toBe(307);
  return new URL(response.headers.get('location')!);
}

function postRequest(body: object, ip: string) {
  return POST(new NextRequest(`${CANONICAL_ORIGIN}${BOOKING_PATH}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-forwarded-for': ip },
    body: JSON.stringify(body),
  }));
}

const validBooking = {
  tenant: TENANT_ID,
  name: 'Pat Public',
  email: REQUESTER_EMAIL,
  service_id: SERVICE_ID,
  requested_date: '2030-01-15',
  requested_time: '14:00',
};

describe('public appointment booking email links', () => {
  beforeEach(() => {
    vi.stubEnv('NEXT_PUBLIC_APP_URL', CANONICAL_ORIGIN);
    hoisted.portalDomains = [];
    vi.stubEnv('NEXTAUTH_URL', CANONICAL_ORIGIN);
    hoisted.inserted.length = 0;
    hoisted.domainReads = 0;
    hoisted.sendEmail.mockReset().mockResolvedValue({ success: true });
  });

  afterEach(() => vi.unstubAllEnvs());

  it.each([
    [null, 'active', false, false],
    ['both', 'active', true, true],
    ['msp', 'active', true, false],
    ['client_portal', 'active', false, true],
    ['both', 'disabled', false, false],
  ])('emits audience-specific mail for a %s %s domain', async (surface, status, staffVanity, portalVanity) => {
    hoisted.portalDomains = [
      { tenant: 'other-tenant', domain: 'other.example.test', surface: 'both', status: 'active' },
      ...(surface ? [{ tenant: TENANT_ID, domain: CUSTOM_DOMAIN, surface, status }] : []),
    ];

    const response = await postRequest(validBooking, '203.0.113.9');
    expect(response.status).toBe(200);
    const bodyText = await response.text();
    expect(JSON.parse(bodyText)).toMatchObject({ success: true, reference_number: expect.stringMatching(/^APT-/) });

    expect(hoisted.inserted).toHaveLength(1);
    expect(hoisted.inserted[0]).toMatchObject({
      table: 'appointment_requests',
      row: { tenant: TENANT_ID, is_authenticated: false, status: 'pending' },
    });
    const id = hoisted.inserted[0].row.appointment_request_id as string;
    expect(id).toBeTruthy();
    expect(bodyText).not.toContain(id);
    expect(hoisted.domainReads).toBe(1);

    expect(hoisted.sendEmail).toHaveBeenCalledTimes(2);
    const [requester, technician] = hoisted.sendEmail.mock.calls.map(([message]) => message);
    expect(requester).toMatchObject({ to: REQUESTER_EMAIL, tenantId: TENANT_ID, mailClass: 'scheduling' });
    expect(technician).toMatchObject({ to: TECHNICIAN_EMAIL, tenantId: TENANT_ID, mailClass: 'scheduling' });
    const approvalBase = staffVanity ? `https://${CUSTOM_DOMAIN}` : CANONICAL_ORIGIN;
    const portalBase = portalVanity ? `https://${CUSTOM_DOMAIN}` : CANONICAL_ORIGIN;
    const approvalLink = `${approvalBase}/msp/schedule?requestId=${id}`;
    expect(technician.text).toContain(approvalLink);
    expect(technician.html).toContain(`href="${approvalLink.replace('=', '&#x3D;')}"`);
    const portalLink = `${portalBase}/client-portal/appointments`;
    expect(requester.text).toBe(`Visit portal: ${portalLink}`);
    expect(requester.html).toContain(`href="${portalLink}"`);

    const approval = new URL(technician.text.match(/https?:\/\/[^\s]+\/msp\/schedule\?requestId=[^\s]+/)![0]);
    const technicianLogin = await signedOutRedirect(approval);
    expect(technicianLogin.origin).toBe(approvalBase);
    expect(technicianLogin.pathname).toBe('/auth/signin');
    expect(technicianLogin.searchParams.get('callbackUrl')).toBe(`/msp/schedule?requestId=${id}`);

    const portal = new URL(requester.text.slice('Visit portal: '.length));
    const requesterLogin = await signedOutRedirect(portal);
    expect(requesterLogin.origin).toBe(CANONICAL_ORIGIN);
    expect(requesterLogin.pathname).toBe('/auth/client-portal/signin');
    expect(requesterLogin.searchParams.get('portalDomain')).toBe(portalVanity ? CUSTOM_DOMAIN : null);
    expect(new URL(requesterLogin.searchParams.get('callbackUrl')!, requesterLogin.origin).href).toBe(portalLink);
  });
});

describe('signed-out appointment redirects behind TLS', () => {
  beforeEach(() => {
    vi.stubEnv('NEXTAUTH_URL', CANONICAL_ORIGIN);
    hoisted.portalDomains = [{ tenant: TENANT_ID, domain: CUSTOM_DOMAIN, surface: 'both', status: 'active' }];
  });

  afterEach(() => vi.unstubAllEnvs());

  it.each(['', ':8443'])('retains the external HTTPS authority (%s) and schedule destination', async (port) => {
    const origin = `https://${CUSTOM_DOMAIN}${port}`;
    const path = '/msp/schedule?requestId=example-request';
    const login = await signedOutRedirect(new URL(path, origin));
    expect(login.origin).toBe(origin);
    expect(login.pathname).toBe('/auth/signin');
    expect(login.searchParams.get('callbackUrl')).toBe(path);
  });

  it.each(['', ':8443'])('retains the external HTTPS authority (%s) and portal destination through canonical sign-in', async (port) => {
    const authority = `${CUSTOM_DOMAIN}${port}`;
    const destination = new URL(`https://${authority}/client-portal/appointments?filter=open&filter=upcoming`);
    const login = await signedOutRedirect(destination);
    expect(login.origin).toBe(CANONICAL_ORIGIN);
    expect(login.pathname).toBe('/auth/client-portal/signin');
    expect(login.searchParams.get('portalDomain')).toBe(authority);
    expect(login.searchParams.get('callbackUrl')).toBe(destination.href);
  });

  it('honors a rewritten Host only when forwarded host trust is enabled', async () => {
    const destination = new URL(`https://${CUSTOM_DOMAIN}:8443/client-portal/appointments`);
    const headers = { host: new URL(CANONICAL_ORIGIN).host, 'x-forwarded-host': destination.host };
    vi.stubEnv('DEPLOYMENT_PROFILE', 'hosted');
    vi.stubEnv('TRUST_FORWARDED_HOST', 'false');
    const untrusted = await signedOutRedirect(destination, headers);
    expect(untrusted.searchParams.get('portalDomain')).toBeNull();
    expect(untrusted.searchParams.get('callbackUrl')).toBe(destination.pathname);

    vi.stubEnv('TRUST_FORWARDED_HOST', 'true');
    const trusted = await signedOutRedirect(destination, headers);
    expect(trusted.origin).toBe(CANONICAL_ORIGIN);
    expect(trusted.searchParams.get('callbackUrl')).toBe(destination.href);
  });

  it.each(['client_portal', 'inactive'])('keeps MSP schedule on canonical for a %s vanity host', async (surface) => {
    hoisted.portalDomains[0].surface = surface === 'inactive' ? 'both' : surface;
    hoisted.portalDomains[0].status = surface === 'inactive' ? 'disabled' : 'active';
    const path = '/msp/schedule?requestId=example-request';
    const redirect = await signedOutRedirect(new URL(path, `https://${CUSTOM_DOMAIN}`));
    expect(redirect.href).toBe(CANONICAL_ORIGIN + path);
  });

  it('keeps an MSP-only vanity host on the MSP surface', async () => {
    hoisted.portalDomains[0].surface = 'msp';
    const redirect = await signedOutRedirect(new URL(`https://${CUSTOM_DOMAIN}/client-portal/appointments`));
    expect(redirect.href).toBe(`https://${CUSTOM_DOMAIN}/msp/dashboard`);
  });
});
