/**
 * Tests for email template processing: variable substitution (including
 * nested objects), HTML-to-text conversion and the DB-backed template
 * lookup with tenant/system + locale fallback.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { BaseEmailService } from '../BaseEmailService';
import * as tenantProcessors from '../tenant/templateProcessors';
import { renderEmailTemplate } from '../renderEmailTemplate';

const { warnMock } = vi.hoisted(() => ({ warnMock: vi.fn() }));
vi.mock('@alga-psa/core/logger', () => ({
  __esModule: true,
  default: { debug: vi.fn(), info: vi.fn(), warn: warnMock, error: vi.fn() },
}));
import {
  StaticTemplateProcessor,
  CustomTemplateProcessor,
  DatabaseTemplateProcessor
} from '../templateProcessors';

describe('StaticTemplateProcessor', () => {
  beforeEach(() => warnMock.mockClear());

  it('HTML-escapes <script>, & and quotes in the html body only', async () => {
    const processor = new StaticTemplateProcessor('Re: {{name}}', '<p>{{name}}</p>', '{{name}}');
    const name = `<script>alert("x")</script> Tom & 'Jerry'`;
    const result = await processor.process({ templateData: { name } });

    expect(result.html).toBe('<p>&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; Tom &amp; &#x27;Jerry&#x27;</p>');
    expect(result.html).not.toContain('<script>');
    // A subject line / plain text must never gain &amp; or &lt;
    expect(result.subject).toBe(`Re: ${name}`);
    expect(result.text).toBe(name);
  });

  it('renders the escaped email fixture (acceptance snapshot)', async () => {
    const processor = new StaticTemplateProcessor(
      'Welcome to {{workspace}}',
      [
        '<!doctype html>',
        '<html><body>',
        '<h1>Welcome to {{workspace}}</h1>',
        '<p>Hi {{user.name}}, <a href="{{link}}">open your portal</a>.</p>',
        '<div>{{{buttons}}}</div>',
        '</body></html>',
        '',
      ].join('\n'),
    );
    const { html } = await processor.process({
      templateData: {
        workspace: '<img src=x onerror=alert(1)> & "Co"',
        user: { name: "O'Brien <admin>" },
        link: 'https://example.com/?a=1&b=2',
        buttons: '<b>prepared</b>',
      },
    });
    await expect(html).toMatchFileSnapshot('./__snapshots__/escapedEmail.html');
  });

  it('substitutes {{variable}} placeholders in subject, html and text', async () => {
    const processor = new StaticTemplateProcessor(
      'Hello {{name}}',
      '<p>Hi {{name}}, your ticket {{ticketId}} is ready.</p>',
      'Hi {{name}}, your ticket {{ticketId}} is ready.'
    );

    await expect(
      processor.process({ templateData: { name: 'Natallia', ticketId: 'T-42' } })
    ).resolves.toEqual({
      subject: 'Hello Natallia',
      html: '<p>Hi Natallia, your ticket T-42 is ready.</p>',
      text: 'Hi Natallia, your ticket T-42 is ready.'
    });
  });

  it('renders nested objects through dotted paths', async () => {
    const processor = new StaticTemplateProcessor(
      '{{ticket.priority}} ticket from {{user.profile.firstName}}',
      '<p>{{ticket.id}}</p>'
    );

    const result = await processor.process({
      templateData: {
        ticket: { id: 'T-1', priority: 'High' },
        user: { profile: { firstName: 'Ada' } }
      }
    });

    expect(result.subject).toBe('High ticket from Ada');
    expect(result.html).toBe('<p>T-1</p>');
  });

  it('replaces every occurrence of a placeholder and renders null/undefined as empty string', async () => {
    const processor = new StaticTemplateProcessor(
      '{{a}} and {{a}}',
      '<p>{{missingValue}}</p>'
    );

    const result = await processor.process({
      templateData: { a: 'x', missingValue: null }
    });

    expect(result.subject).toBe('x and x');
    expect(result.html).toBe('<p></p>');
  });

  it('renders a missing value as empty instead of sending the placeholder (Handlebars semantics)', async () => {
    const processor = new StaticTemplateProcessor('Hi {{name}}', '<p>{{name}}</p>');
    const result = await processor.process({ templateData: { other: 'value' } });
    expect(result).toMatchObject({ subject: 'Hi ', html: '<p></p>' });
  });

  it('does not flatten arrays or Date values', async () => {
    const when = new Date('2024-06-01T00:00:00Z');
    const processor = new StaticTemplateProcessor('{{tags}} at {{when}}', '<p></p>');

    const result = await processor.process({
      templateData: { tags: ['a', 'b'], when }
    });

    expect(result.subject).toBe(`a,b at ${String(when)}`);
  });

  it('derives the text body from the html when no text template is provided', async () => {
    const processor = new StaticTemplateProcessor(
      'Subject',
      '<div><h1>Title</h1>\n  <p>Line   one</p></div>'
    );

    const result = await processor.process({});
    expect(result.text).toBe('Title Line one');
  });

  it('returns the templates untouched when no template data is given', async () => {
    const processor = new StaticTemplateProcessor('S {{x}}', '<p>{{x}}</p>', 't {{x}}');
    await expect(processor.process({})).resolves.toEqual({
      subject: 'S {{x}}',
      html: '<p>{{x}}</p>',
      text: 't {{x}}'
    });
  });
});

describe('CustomTemplateProcessor', () => {
  it('loads templates through the provided loader and applies substitution', async () => {
    const loader = vi.fn(async () => ({
      subject: 'Loaded {{kind}}',
      html: '<p>{{kind}}</p>'
    }));
    const processor = new CustomTemplateProcessor(loader);

    const result = await processor.process({ templateData: { kind: 'invoice' }, locale: 'fr' });

    expect(loader).toHaveBeenCalledWith({ templateData: { kind: 'invoice' }, locale: 'fr' });
    expect(result).toEqual({
      subject: 'Loaded invoice',
      html: '<p>invoice</p>',
      text: 'invoice'
    });
  });
});

/**
 * Minimal fake knex: knex('table').where(filters).first() resolving against
 * a list of seeded template rows, recording every lookup for assertions.
 */
function createFakeKnex(rows: Array<Record<string, any>>) {
  const lookups: Array<{ table: string; filters: Record<string, any> }> = [];

  const normalizeColumn = (column: string) => column.split('.').pop() ?? column;
  const normalizeFilters = (args: unknown[]): Record<string, any> => {
    const [first, second] = args;
    if (typeof first === 'string') {
      return { [normalizeColumn(first)]: second };
    }

    return Object.fromEntries(
      Object.entries(first as Record<string, any>).map(([key, value]) => [normalizeColumn(key), value])
    );
  };

  const createQuery = (table: string, filters: Record<string, any> = {}) => ({
    where(...args: unknown[]) {
      return createQuery(table, { ...filters, ...normalizeFilters(args) });
    },
    async first() {
      lookups.push({ table, filters });
      return rows.find(
        (row) =>
          row.__table === table &&
          Object.entries(filters).every(([key, value]) => row[key] === value)
      );
    }
  });

  const knex = (table: string) => createQuery(table);
  return { knex: knex as any, lookups };
}

describe('DatabaseTemplateProcessor', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('prefers the tenant template in the requested locale', async () => {
    const { knex } = createFakeKnex([
      {
        __table: 'tenant_email_templates',
        tenant: 't1',
        name: 'welcome',
        language_code: 'fr',
        subject: 'Bonjour {{name}}',
        html_content: '<p>Bonjour {{name}}</p>',
        text_content: 'Bonjour {{name}}'
      },
      {
        __table: 'system_email_templates',
        name: 'welcome',
        language_code: 'fr',
        subject: 'system-fr',
        html_content: '<p>system</p>',
        text_content: null
      }
    ]);

    const processor = new DatabaseTemplateProcessor(knex, 'welcome');
    await expect(
      processor.process({ tenantId: 't1', locale: 'fr', templateData: { name: 'Ada' } })
    ).resolves.toEqual({
      subject: 'Bonjour Ada',
      html: '<p>Bonjour Ada</p>',
      text: 'Bonjour Ada'
    });
  });

  it('falls back tenant-fr -> tenant-en -> system-fr -> system-en in order', async () => {
    const { knex, lookups } = createFakeKnex([
      {
        __table: 'system_email_templates',
        name: 'welcome',
        language_code: 'en',
        subject: 'system-en',
        html_content: '<p>system en</p>',
        text_content: 'system en'
      }
    ]);

    const processor = new DatabaseTemplateProcessor(knex, 'welcome');
    const result = await processor.process({ tenantId: 't1', locale: 'fr' });

    expect(result.subject).toBe('system-en');
    expect(lookups).toEqual([
      { table: 'tenant_email_templates', filters: { tenant: 't1', name: 'welcome', language_code: 'fr' } },
      { table: 'tenant_email_templates', filters: { tenant: 't1', name: 'welcome', language_code: 'en' } },
      { table: 'system_email_templates', filters: { name: 'welcome', language_code: 'fr' } },
      { table: 'system_email_templates', filters: { name: 'welcome', language_code: 'en' } }
    ]);
  });

  it('skips tenant lookups entirely when no tenantId is given', async () => {
    const { knex, lookups } = createFakeKnex([
      {
        __table: 'system_email_templates',
        name: 'welcome',
        language_code: 'en',
        subject: 'system-en',
        html_content: '<p>system en</p>',
        text_content: 'system en'
      }
    ]);

    const processor = new DatabaseTemplateProcessor(knex, 'welcome');
    await processor.process({});

    expect(lookups.every((lookup) => lookup.table === 'system_email_templates')).toBe(true);
  });

  it('derives text from html_content when text_content is empty', async () => {
    const { knex } = createFakeKnex([
      {
        __table: 'system_email_templates',
        name: 'welcome',
        language_code: 'en',
        subject: 's',
        html_content: '<p>Hello <b>world</b></p>',
        text_content: null
      }
    ]);

    const processor = new DatabaseTemplateProcessor(knex, 'welcome');
    const result = await processor.process({});
    expect(result.text).toBe('Hello world');
  });

  it('throws when the template cannot be found anywhere', async () => {
    const { knex } = createFakeKnex([]);
    const processor = new DatabaseTemplateProcessor(knex, 'missing-template');

    await expect(processor.process({ tenantId: 't1', locale: 'de' })).rejects.toThrow(
      "Template 'missing-template' not found"
    );
  });
});

describe.each([
  { scope: 'root', Database: DatabaseTemplateProcessor, Static: StaticTemplateProcessor, Custom: CustomTemplateProcessor },
  { scope: 'tenant', Database: tenantProcessors.DatabaseTemplateProcessor, Static: tenantProcessors.StaticTemplateProcessor, Custom: tenantProcessors.CustomTemplateProcessor },
])('$scope Handlebars processors', ({ Database, Static, Custom }) => {
  const tenantId = 't1';
  const templateName = 'email-verification';
  const row = {
    __table: 'tenant_email_templates',
    tenant: tenantId,
    name: templateName,
    language_code: 'en',
    subject: '{{user.name}} {{missing}}',
    html_content: '<p>{{user.name}} {{missing}} {{{raw}}}</p>',
    text_content: '{{user.name}} {{missing}} {{{raw}}}',
  };

  beforeEach(() => vi.clearAllMocks());

  it('renders nested data, missing keys and raw HTML in every processor', async () => {
    const { knex } = createFakeKnex([row]);
    const data = { user: { name: '<tag "X"> & Co' }, raw: '<b>prepared</b>' };
    const input = { tenantId, templateData: data };
    const expected = {
      subject: '<tag "X"> & Co ',
      html: '<p>&lt;tag &quot;X&quot;&gt; &amp; Co  <b>prepared</b></p>',
      text: '<tag "X"> & Co  <b>prepared</b>',
    };
    for (const processor of [
      new Database(knex, templateName),
      new Static(row.subject, row.html_content, row.text_content),
      new Custom(async () => ({ subject: row.subject, html: row.html_content, text: row.text_content })),
    ]) {
      await expect(processor.process(input)).resolves.toEqual(expected);
    }
  });

  it('renders a database row with empty data and passes already rendered static content through', async () => {
    const { knex } = createFakeKnex([row]);
    await expect(new Database(knex, templateName).process({ tenantId })).resolves.toEqual({
      subject: ' ', html: '<p>  </p>', text: '  ',
    });
    await expect(new Static('{{name}}', '<p>{{name}}</p>', '{{name}}').process({ tenantId })).resolves.toEqual({
      subject: '{{name}}', html: '<p>{{name}}</p>', text: '{{name}}',
    });
  });

  it.each([
    ['subject', 'subject'],
    ['html', 'html_content'],
    ['text', 'text_content'],
  ] as const)('returns a safe failure and never sends a malformed %s', async (field, column) => {
    const secret = 'https://example.invalid/sensitive-link';
    const { knex } = createFakeKnex([{ ...row, [column]: `{{#if user}}${secret}` }]);
    const sendEmail = vi.fn();
    class TestEmailService extends BaseEmailService {
      protected async getEmailProvider() { return null; }
      protected getFromAddress() { return 'sender@example.invalid'; }
      protected getServiceName() { return 'TestEmailService'; }
    }
    const result = await new TestEmailService().sendEmail({
      to: 'recipient@example.invalid',
      mailClass: 'account',
      tenantId,
      templateData: { user: { name: secret } },
      templateProcessor: new Database(knex, templateName),
      resolvedEmailProvider: { providerId: 'test', providerType: 'smtp', sendEmail } as never,
    });
    expect(result).toEqual({
      success: false,
      error: `Cannot render email-verification ${field}`,
      metadata: { definitelyNotSent: true, retryable: false, errorCode: 'EMAIL_TEMPLATE_RENDER_FAILED' },
    });
    expect(warnMock).toHaveBeenCalledExactlyOnceWith('Email template rendering failed', {
      templateName, field, line: 1,
    });
    expect(JSON.stringify(warnMock.mock.calls)).not.toContain(secret);
    expect(sendEmail).not.toHaveBeenCalled();
  });
});

it('keeps tenant-specific locale normalization and missing-template context', async () => {
  const { knex } = createFakeKnex([{
    __table: 'tenant_email_templates',
    tenant: 't1',
    name: 'welcome',
    language_code: 'fr',
    subject: 'Bonjour',
    html_content: '<p>Bonjour</p>',
    text_content: 'Bonjour',
  }]);
  await expect(new tenantProcessors.DatabaseTemplateProcessor(knex, 'welcome')
    .process({ tenantId: 't1', locale: 'FR' })).resolves.toMatchObject({ subject: 'Bonjour' });
  await expect(new tenantProcessors.DatabaseTemplateProcessor(knex, 'missing')
    .process({ tenantId: 't1' })).rejects.toThrow("Template 'missing' not found for tenant t1");
});

it('sanitizes invocation failures as well as parse errors', () => {
  warnMock.mockClear();
  expect(() => renderEmailTemplate('{{broken value}}', { value: 'private' }, {
    templateName: 'invocation', field: 'text',
  })).toThrow('Cannot render invocation text');
  expect(warnMock).toHaveBeenCalledExactlyOnceWith('Email template rendering failed', {
    templateName: 'invocation', field: 'text', line: undefined,
  });
});
