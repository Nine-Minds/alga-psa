import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import logger from '@alga-psa/core/logger';
import { renderEmailTemplateFields } from './renderEmailTemplate';
import { normalizeLocale, SupportedLocale } from './lib/localeConfig';

const SYSTEM_EMAIL_TEMPLATE_LOOKUP_TENANT = '__system_email_template_lookup__';

export interface EmailTemplateContent {
  subject: string;
  html: string;
  text: string;
}

/**
 * The template row the lookup picked, before any variable is replaced.
 */
export interface ResolvedEmailTemplate extends EmailTemplateContent {
  /**
   * The language the chosen row is written in — not the requested locale. A
   * tenant that keeps an English-only copy of a template sends English to a
   * German recipient, so a caller that renders a value into the body (a
   * duration, a date) has to format it in this language or the email ends up
   * half-translated.
   */
  language: SupportedLocale;
}

export interface TemplateProcessorOptions {
  tenantId?: string;
  templateData?: Record<string, any>;
  locale?: SupportedLocale;
}

/**
 * Base interface for all template processors
 */
export interface ITemplateProcessor {
  process(options: TemplateProcessorOptions): Promise<EmailTemplateContent>;
}

/**
 * Abstract base class with common template processing functionality
 */
export abstract class BaseTemplateProcessor implements ITemplateProcessor {
  abstract process(options: TemplateProcessorOptions): Promise<EmailTemplateContent>;

  /**
   * Convert HTML to plain text
   */
  protected htmlToText(html: string): string {
    return html
      .replace(/<[^>]*>/g, '') // Remove HTML tags
      .replace(/\s+/g, ' ')    // Normalize whitespace
      .trim();
  }
}

/**
 * Template processor that loads templates from the database
 * with tenant-specific and system fallback logic, including i18n support
 */
export class DatabaseTemplateProcessor extends BaseTemplateProcessor {
  constructor(
    private knex: Knex | Knex.Transaction,
    private templateName: string
  ) {
    super();
  }

  private tenantTemplatesQuery(tenantId: string) {
    return tenantDb(this.knex, tenantId).table('tenant_email_templates');
  }

  private systemTemplatesQuery(tenantId?: string) {
    return tenantDb(this.knex, tenantId ?? SYSTEM_EMAIL_TEMPLATE_LOOKUP_TENANT)
      .table('system_email_templates');
  }

  async process(options: TemplateProcessorOptions): Promise<EmailTemplateContent> {
    return this.renderResolved(await this.resolveTemplate(options), options);
  }

  /** Variable replacement over a row the lookup already picked. */
  protected renderResolved(
    template: ResolvedEmailTemplate,
    options: TemplateProcessorOptions
  ): EmailTemplateContent {
    return renderEmailTemplateFields(template, options.templateData ?? {}, this.templateName);
  }

  /**
   * The row this send will actually use, with the language it is written in.
   *
   * The lookup order lives here only: a caller that needs the language before
   * the body is rendered resolves once and hands the content to a
   * StaticTemplateProcessor, so the language and the body always come from the
   * same row.
   */
  async resolveTemplate(options: TemplateProcessorOptions): Promise<ResolvedEmailTemplate> {
    const { tenantId, locale = 'en' } = options;

    // Try to get tenant-specific template first
    let template: any = null;

    if (tenantId) {
      logger.debug(`[DatabaseTemplateProcessor] Looking for tenant template '${this.templateName}' with locale '${locale}' for tenant '${tenantId}'`);
      template = await this.tenantTemplatesQuery(tenantId)
        .where({ name: this.templateName, language_code: locale })
        .first();

      logger.debug(`[DatabaseTemplateProcessor] Tenant template found:`, template ? {
        name: template.name,
        language_code: template.language_code
      } : 'null');

      // If requested language not found, fall back to English for tenant templates
      if (!template && locale !== 'en') {
        logger.debug(`[DatabaseTemplateProcessor] Tenant template not found for locale '${locale}', trying English`);
        template = await this.tenantTemplatesQuery(tenantId)
          .where({ name: this.templateName, language_code: 'en' })
          .first();

        logger.debug(`[DatabaseTemplateProcessor] English tenant template:`, template ? {
          name: template.name,
          language_code: template.language_code
        } : 'null');
      }
    }

    // Fall back to system template if no tenant template
    if (!template) {
      logger.debug(`[DatabaseTemplateProcessor] Looking for template '${this.templateName}' with locale '${locale}'`);

      // Try to get template in requested language
      template = await this.systemTemplatesQuery(tenantId)
        .where({ name: this.templateName, language_code: locale })
        .first();

      logger.debug(`[DatabaseTemplateProcessor] Template found:`, template ? {
        name: template.name,
        language_code: template.language_code
      } : 'null');

      // If requested language not found, fall back to English
      if (!template && locale !== 'en') {
        logger.warn(`[DatabaseTemplateProcessor] Template '${this.templateName}' not found for locale '${locale}', falling back to English`);
        template = await this.systemTemplatesQuery(tenantId)
          .where({ name: this.templateName, language_code: 'en' })
          .first();

        logger.debug(`[DatabaseTemplateProcessor] English fallback template:`, template ? {
          name: template.name,
          language_code: template.language_code
        } : 'null');
      }
    }

    if (!template) {
      throw new Error(`Template '${this.templateName}' not found`);
    }

    const html = template.html_content;

    return {
      subject: template.subject,
      html,
      text: template.text_content || this.htmlToText(html),
      language: normalizeLocale(template.language_code) ?? 'en'
    };
  }
}

/**
 * A database template whose data depends on the language of the row the lookup
 * actually picks. `deriveData` is handed that language and returns the values
 * to render with it, so a formatted duration lands in the body in the body's
 * own language — not in the recipient's requested locale, which a tenant that
 * keeps an English-only copy of the template would contradict.
 *
 * The lookup stays inside the processor, where every other send keeps it: a
 * caller that resolved the row itself would be reading the template tables from
 * its own module. The row is resolved once per instance, so the tenant provider
 * and a system-provider retry of the same message render the same body.
 *
 * `deriveData` may be async: the survey's score labels have to be read out of
 * the locale files for the row's language before they can be rendered.
 */
export class LanguageAwareTemplateProcessor extends DatabaseTemplateProcessor {
  private resolved?: Promise<ResolvedEmailTemplate>;

  constructor(
    knex: Knex | Knex.Transaction,
    templateName: string,
    private deriveData: (language: SupportedLocale) => Record<string, any> | Promise<Record<string, any>>
  ) {
    super(knex, templateName);
  }

  async process(options: TemplateProcessorOptions): Promise<EmailTemplateContent> {
    const template = await (this.resolved ??= this.resolveTemplate(options));
    const derived = await this.deriveData(template.language);
    return this.renderResolved(template, {
      ...options,
      templateData: { ...options.templateData, ...derived }
    });
  }
}

/**
 * Template processor that uses static template strings
 */
export class StaticTemplateProcessor extends BaseTemplateProcessor {
  constructor(
    private subject: string,
    private html: string,
    private text?: string,
    private templateName = 'static',
    private options: { preserveEmptyText?: boolean } = {},
  ) {
    super();
  }

  async process({ templateData }: TemplateProcessorOptions): Promise<EmailTemplateContent> {
    const text = this.options.preserveEmptyText ? this.text : this.text || undefined;
    const template = {
      subject: this.subject,
      html: this.html,
      text: text ?? this.htmlToText(this.html),
    };
    return templateData ? renderEmailTemplateFields(template, templateData, this.templateName) : template;
  }
}

/**
 * Template processor that loads templates from files
 * (Could be implemented later if needed)
 */
export class FileTemplateProcessor extends BaseTemplateProcessor {
  constructor(
    private templatePath: string,
    private fileReader?: (path: string) => Promise<string>
  ) {
    super();
  }

  async process(options: TemplateProcessorOptions): Promise<EmailTemplateContent> {
    // This is a placeholder implementation
    // In a real implementation, you would read template files
    throw new Error('FileTemplateProcessor not yet implemented');
  }
}

/**
 * Template processor that allows for custom template loading logic
 */
export class CustomTemplateProcessor extends BaseTemplateProcessor {
  constructor(
    private loader: (options: TemplateProcessorOptions) => Promise<{
      subject: string;
      html: string;
      text?: string;
    }>
  ) {
    super();
  }

  async process(options: TemplateProcessorOptions): Promise<EmailTemplateContent> {
    const { subject, html, text = this.htmlToText(html) } = await this.loader(options);
    const template = { subject, html, text };
    return options.templateData ? renderEmailTemplateFields(template, options.templateData, 'custom') : template;
  }
}
