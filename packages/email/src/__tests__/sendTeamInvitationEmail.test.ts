import type { Knex } from 'knex';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const {
  getConnectionMock,
  resolveEmailLocaleMock,
  systemSendMock,
  tenantSendMock,
} = vi.hoisted(() => ({
  getConnectionMock: vi.fn(),
  resolveEmailLocaleMock: vi.fn(),
  systemSendMock: vi.fn(),
  tenantSendMock: vi.fn(),
}));

// The real tenantDb is kept: template selection goes through it, and whether a
// tenant row or a system row wins is exactly what these tests are about.
vi.mock('@alga-psa/db', async () => {
  const actual = await vi.importActual<typeof import('@alga-psa/db')>('@alga-psa/db');
  return {
    ...actual,
    getConnection: getConnectionMock,
    runWithTenant: (_tenant: string, callback: () => Promise<unknown>) => callback(),
  };
});

vi.mock('../index', () => ({
  getSystemEmailService: vi.fn(async () => ({ sendEmail: systemSendMock })),
  TenantEmailService: {
    getInstance: vi.fn(() => ({ sendEmail: tenantSendMock })),
  },
}));

vi.mock('../emailLocaleResolver', () => ({
  resolveEmailLocale: resolveEmailLocaleMock,
}));

import { sendTeamInvitationEmail } from '../sendTeamInvitationEmail';

const TENANT = 'tenant-1';

type TemplateRow = {
  __table: 'tenant_email_templates' | 'system_email_templates';
  tenant?: string;
  name: string;
  language_code: string;
  subject: string;
  html_content: string;
  text_content: string | null;
};

/**
 * A disposable stand-in for tenant_email_templates / system_email_templates,
 * so the real lookup order runs over the rows a test seeds.
 */
function createFakeTemplateKnex(rows: TemplateRow[]): Knex {
  const normalizeColumn = (column: string) => column.split('.').pop() ?? column;
  const normalizeFilters = (args: unknown[]): Record<string, unknown> => {
    const [first, second] = args;
    if (typeof first === 'string') {
      return { [normalizeColumn(first)]: second };
    }
    return Object.fromEntries(
      Object.entries(first as Record<string, unknown>).map(([key, value]) => [normalizeColumn(key), value])
    );
  };

  const createQuery = (table: string, filters: Record<string, unknown>): any => ({
    where(...args: unknown[]) {
      return createQuery(table, { ...filters, ...normalizeFilters(args) });
    },
    async first() {
      return rows.find(
        (row) =>
          row.__table === table &&
          Object.entries(filters).every(([key, value]) => (row as Record<string, unknown>)[key] === value)
      );
    },
  });

  return ((table: string) => createQuery(table, {})) as unknown as Knex;
}

/** The warning sentence the team-invitation template rows carry in production. */
const warning = {
  en: 'This invitation link will expire in <strong>{{expirationTime}}</strong>.',
  de: 'Dieser Einladungslink läuft in <strong>{{expirationTime}}</strong> ab.',
  fr: 'Ce lien d’invitation expirera dans <strong>{{expirationTime}}</strong>.',
  es: 'Este enlace de invitación expirará en <strong>{{expirationTime}}</strong>.',
  sv: 'Den här inbjudningslänken slutar gälla om <strong>{{expirationTime}}</strong>.',
  it: 'Questo link di invito scadrà tra <strong>{{expirationTime}}</strong>.',
  nl: 'Deze uitnodigingslink verloopt over <strong>{{expirationTime}}</strong>.',
  pl: 'Ten link zaproszeniowy wygaśnie za <strong>{{expirationTime}}</strong>.',
  pt: 'Este link de convite expirará em <strong>{{expirationTime}}</strong>.',
} as const;

const subjects = {
  en: 'You have been invited to join {{tenantName}}',
  de: 'Sie wurden eingeladen, {{tenantName}} beizutreten',
  fr: 'Vous avez été invité à rejoindre {{tenantName}}',
  es: 'Le han invitado a unirse a {{tenantName}}',
  sv: 'Du har blivit inbjuden till {{tenantName}}',
  it: 'Sei stato invitato a unirti a {{tenantName}}',
  nl: 'U bent uitgenodigd om lid te worden van {{tenantName}}',
  pl: 'Zostałeś zaproszony do {{tenantName}}',
  pt: 'Você foi convidado para se juntar a {{tenantName}}',
} as const;

function systemRow(language: keyof typeof warning): TemplateRow {
  return {
    __table: 'system_email_templates',
    name: 'team-invitation',
    language_code: language,
    subject: subjects[language],
    html_content: `<p>${warning[language]}</p>`,
    text_content: null,
  };
}

function tenantRow(language: keyof typeof warning): TemplateRow {
  return {
    __table: 'tenant_email_templates',
    tenant: TENANT,
    name: 'team-invitation',
    language_code: language,
    subject: `[Example MSP] ${subjects[language]}`,
    html_content: `<p>Example MSP copy — ${warning[language]}</p>`,
    text_content: null,
  };
}

/** Every supported locale has a system template, as production does. */
const SYSTEM_TEMPLATES = (['en', 'de', 'fr', 'es', 'sv', 'it', 'nl', 'pl', 'pt'] as const).map(systemRow);

function seedTemplates(rows: TemplateRow[]): void {
  getConnectionMock.mockResolvedValue(createFakeTemplateKnex(rows));
}

const params = {
  email: 'newhire@example.test',
  teamMemberName: 'Tess Technician',
  tenantName: 'Example MSP',
  roleName: 'Technician',
  invitedByName: 'Avery Admin',
  inviteLink: 'https://app.example.test/auth/team/setup?token=abc',
  validityDays: 7,
  tenant: TENANT,
};

/** Render what a provider was handed, the way BaseEmailService would. */
async function renderedBy(sendMock: typeof tenantSendMock) {
  const call = sendMock.mock.calls[0]?.[0];
  expect(call, 'expected the provider to be called').toBeTruthy();
  return call.templateProcessor.process({
    templateData: call.templateData,
    tenantId: call.tenantId,
    locale: call.locale,
  });
}

/**
 * The tenant's validity is a number of days; what the invitee reads has to be
 * their own language, not the English "24 hours" the invitation used to promise.
 */
describe('sendTeamInvitationEmail validity wording', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    seedTemplates(SYSTEM_TEMPLATES);
    resolveEmailLocaleMock.mockResolvedValue('en');
    tenantSendMock.mockResolvedValue({ success: true });
    systemSendMock.mockResolvedValue({ success: true });
  });

  // Which space ICU puts between the number and the unit is its business (fr
  // uses a narrow no-break space), so compare on the wording. Read out of the
  // rendered body: the duration is derived from the template the lookup picks,
  // so the body is the only place it exists.
  const expirationTimeOf = async () => {
    const rendered = await renderedBy(tenantSendMock);
    return String(rendered.html.match(/<strong>([^<]*)<\/strong>/)?.[1] ?? '').replace(/\s/gu, ' ');
  };

  // German and Swedish are read out of DAY_UNIT_OVERRIDES, not ICU: the
  // carrier sentence "läuft in … ab" wants the dative plural "Tagen", and a
  // Swedish invitation says "dagar" rather than ICU's 24-hour "dygn".
  it.each([
    ['en', 7, '7 days'],
    ['en', 1, '1 day'],
    ['de', 7, '7 Tagen'],
    ['de', 1, '1 Tag'],
    ['fr', 3, '3 jours'],
    ['es', 7, '7 días'],
    ['sv', 7, '7 dagar'],
    ['it', 7, '7 giorni'],
    ['nl', 7, '7 dagen'],
    ['pl', 7, '7 dni'],
    ['pt', 1, '1 dia'],
  ])('renders %s validity of %i day(s) as "%s"', async (locale, validityDays, expected) => {
    resolveEmailLocaleMock.mockResolvedValue(locale);

    await sendTeamInvitationEmail({ ...params, validityDays });

    expect(await expirationTimeOf()).toBe(expected);
  });

  it('preserves a render failure without falling back to the system provider', async () => {
    tenantSendMock.mockResolvedValue({
      success: false,
      error: 'Cannot render team-invitation html',
      metadata: { errorCode: 'EMAIL_TEMPLATE_RENDER_FAILED' },
    });

    await expect(sendTeamInvitationEmail(params)).rejects.toThrow('Cannot render team-invitation html');
    expect(systemSendMock).not.toHaveBeenCalled();
  });

  it('never promises an expiry that already passed when handed a nonsense validity', async () => {
    await sendTeamInvitationEmail({ ...params, validityDays: 0 });

    expect(await expirationTimeOf()).toBe('1 day');
  });
});

/**
 * The duration belongs to the template that is actually sent, not to the
 * invitee's resolved locale: a tenant that keeps an English-only copy of
 * 'team-invitation' mails an English body, and an English body saying
 * "expire in 14 Tagen" is the half-translated email this covers.
 */
describe('sendTeamInvitationEmail duration follows the template that is sent', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resolveEmailLocaleMock.mockResolvedValue('de');
    tenantSendMock.mockResolvedValue({ success: true });
    systemSendMock.mockResolvedValue({ success: true });
  });

  it('writes an English duration into a tenant English-only template for a German invitee', async () => {
    seedTemplates([...SYSTEM_TEMPLATES, tenantRow('en')]);

    await sendTeamInvitationEmail({ ...params, validityDays: 14 });

    const rendered = await renderedBy(tenantSendMock);
    expect(rendered.html).toContain('This invitation link will expire in <strong>14 days</strong>');
    expect(rendered.text).toContain('14 days');
    expect(rendered.html).not.toContain('Tage');
  });

  it('uses the German system template and "14 Tagen" when the tenant has no copy', async () => {
    seedTemplates(SYSTEM_TEMPLATES);

    await sendTeamInvitationEmail({ ...params, validityDays: 14 });

    const rendered = await renderedBy(tenantSendMock);
    expect(rendered.html).toContain('Dieser Einladungslink läuft in <strong>14 Tagen</strong> ab');
    expect(rendered.html).not.toContain('14 days');
  });

  it('renders the same language pairing on the system email fallback', async () => {
    seedTemplates([...SYSTEM_TEMPLATES, tenantRow('en')]);
    tenantSendMock.mockResolvedValue({ success: false, error: 'provider unavailable' });

    await sendTeamInvitationEmail({ ...params, validityDays: 14 });

    const rendered = await renderedBy(systemSendMock);
    expect(rendered.html).toContain('This invitation link will expire in <strong>14 days</strong>');
    expect(rendered.html).not.toContain('Tage');
  });
});
