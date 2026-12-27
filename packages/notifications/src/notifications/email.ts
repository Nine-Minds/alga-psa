/**
 * Email Notification Service
 *
 * Handles system-wide and tenant-specific email notifications.
 */

import { createTenantKnex, getConnection, tenantDb } from '@alga-psa/db';
import type { Knex } from 'knex';
import type {
  NotificationSettings,
  SystemEmailTemplate,
  TenantEmailTemplate,
  NotificationCategory,
  NotificationSubtype,
  UserNotificationPreference,
  NotificationLog,
  NotificationService
} from '../types/notification';
import { TenantEmailService, TenantEmailOutboundAdapter } from '@alga-psa/email';
import type { OutboundMailPort } from '@alga-psa/email';
import type { TenantEmailSettings } from '@alga-psa/types';
import { lookupEmailTemplate } from '@alga-psa/email/templateLookup';
import { resolveEmailPreferenceEnabled } from './emailPreferenceState';
import { resolveEmailLocale } from './emailLocaleResolver';
import type { SupportedLocale } from '@alga-psa/core/i18n/config';

export type EmailNotificationResult =
  | { status: 'sent'; messageId?: string }
  | { status: 'skipped'; reason: string };
/**
 * Settings and templates arrive from a server action as a whole object, so the
 * columns the UI never offers — identity, language key, the system template a
 * row shadows — are allow-listed out instead of trusted.
 */
const SETTINGS_WRITABLE_COLUMNS = ['is_enabled', 'default_dont_notify_customer', 'rate_limit_per_minute'] as const;
// The derived_* columns are provenance, never UI input: the actions that call this decide them
// (cleared on every tenant edit), and a payload that names none of them leaves them alone.
const TEMPLATE_WRITABLE_COLUMNS = [
  'subject', 'html_content', 'text_content', 'language_code',
  'derived_from_system_id', 'derived_palette', 'derived_decoration', 'derived_snapshot_hash',
] as const;

function pickDefined<T extends object>(source: T, columns: readonly (keyof T & string)[]): Partial<T> {
  const picked: Partial<T> = {};
  for (const column of columns) {
    if (source?.[column] !== undefined) picked[column] = source[column];
  }
  return picked;
}

export class EmailNotificationService implements NotificationService {
  constructor(
    private readonly outboundMail: OutboundMailPort = new TenantEmailOutboundAdapter(),
    private readonly resolveLocale: typeof resolveEmailLocale = resolveEmailLocale,
  ) {}
  private tenantScopedTable(
    knex: Knex,
    table: string,
    tenant: string
  ) {
    return tenantDb(knex, tenant).table(table) as Knex.QueryBuilder<any, any>;
  }

  private async getTenantEmailSettings(tenantId: string): Promise<TenantEmailSettings | null> {
    const knex = await getConnection(tenantId);
    return TenantEmailService.getTenantEmailSettings(tenantId, knex);
  }

  private async compileTemplate(template: string, data: Record<string, any>): Promise<string> {
    const Handlebars = (await import('handlebars')).default;
    const compiledTemplate = Handlebars.compile(template);
    return compiledTemplate(data);
  }

  private async getTenantKnex() {
    const { knex } = await createTenantKnex();
    return knex;
  }

  async getSettings(tenant: string): Promise<NotificationSettings> {
    const knex = await this.getTenantKnex();
    const settings = await this.tenantScopedTable(knex, 'notification_settings', tenant)
      .first();

    if (!settings) {
      return tenantDb(knex, tenant).table<NotificationSettings>('notification_settings')
        .insert({
          tenant,
          is_enabled: true,
          rate_limit_per_minute: 60
        })
        .returning('*')
        .then(rows => rows[0]);
    }

    return settings;
  }

  async updateSettings(tenant: string, settings: Partial<NotificationSettings>): Promise<NotificationSettings> {
    const knex = await this.getTenantKnex();
    const [updated] = await this.tenantScopedTable(knex, 'notification_settings', tenant)
      .update(pickDefined(settings, SETTINGS_WRITABLE_COLUMNS))
      .returning('*');
    return updated;
  }

  async getSystemTemplate(name: string): Promise<SystemEmailTemplate> {
    const knex = await this.getTenantKnex();
    const template = await tenantDb(knex, '__email_system_template_lookup__')
      .table<SystemEmailTemplate>('system_email_templates')
      .where({ name })
      .first();

    if (!template) {
      throw new Error(`System template '${name}' not found`);
    }

    return template;
  }

  async getTenantTemplate(tenant: string, name: string, locale?: SupportedLocale): Promise<TenantEmailTemplate | null> {
    if (!tenant) {
      throw new Error('Tenant is required for tenant-specific templates');
    }

    const knex = await this.getTenantKnex();

    if (locale) {
      let template = await this.tenantScopedTable(knex, 'tenant_email_templates', tenant)
        .where({ name, language_code: locale })
        .first();

      if (template) return template;

      if (locale !== 'en') {
        template = await this.tenantScopedTable(knex, 'tenant_email_templates', tenant)
          .where({ name, language_code: 'en' })
          .first();

        if (template) return template;
      }
    }

    return this.tenantScopedTable(knex, 'tenant_email_templates', tenant)
      .where({ name })
      .whereNull('language_code')
      .first();
  }

  async createTenantTemplate(
    tenant: string,
    template: Omit<TenantEmailTemplate, 'id' | 'created_at' | 'updated_at'>
  ): Promise<TenantEmailTemplate> {
    const knex = await this.getTenantKnex();

    if (!template.system_template_id) {
      const systemTemplate = await this.tenantScopedTable(knex, 'system_email_templates', tenant)
        .where({ name: template.name })
        .first();

      if (systemTemplate) {
        template.system_template_id = systemTemplate.id;
      }
    }

    const { id: _id, tenant: _tenant, created_at: _createdAt, updated_at: _updatedAt, ...insertable } =
      template as Partial<TenantEmailTemplate>;

    const [created] = await tenantDb(knex, tenant).table<TenantEmailTemplate>('tenant_email_templates')
      .insert({
        ...insertable,
        tenant,
      })
      .returning('*');

    return created;
  }

  async updateTenantTemplate(
    tenant: string,
    id: number,
    template: Partial<TenantEmailTemplate>
  ): Promise<TenantEmailTemplate> {
    const knex = await this.getTenantKnex();
    const [updated] = await this.tenantScopedTable(knex, 'tenant_email_templates', tenant)
      .where({ id })
      .update(pickDefined(template, TEMPLATE_WRITABLE_COLUMNS))
      .returning('*');
    return updated;
  }

  /**
   * The template one email is rendered with, resolved by the shared resolver so a branded row
   * nobody edited reads as the current system template in the tenant's brand. Last resort when the
   * resolver finds nothing: the system template of that name in any language (throws if none).
   */
  async getEffectiveTemplate(
    tenant: string,
    name: string,
    locale?: SupportedLocale
  ): Promise<SystemEmailTemplate | TenantEmailTemplate> {
    if (!tenant) {
      throw new Error('Tenant is required for tenant-specific templates');
    }

    const knex = await this.getTenantKnex();
    const found = await lookupEmailTemplate(tenantDb(knex, tenant), name, locale);
    if (found) return found.template as unknown as SystemEmailTemplate | TenantEmailTemplate;

    return this.getSystemTemplate(name);
  }

  async getCategories(tenant: string): Promise<NotificationCategory[]> {
    const knex = await this.getTenantKnex();
    const db = tenantDb(knex, tenant);
    const query = db.table('notification_categories as nc') as Knex.QueryBuilder<any, any>;
    db.tenantJoin(query, 'tenant_notification_category_settings as tcs', 'tcs.category_id', 'nc.id', {
      type: 'left',
      tenantPredicate: 'literal',
    });

    return query
      .select(
        'nc.id',
        'nc.name',
        'nc.description',
        'nc.created_at',
        'nc.updated_at',
        knex.raw('COALESCE(tcs.is_enabled, true) as is_enabled'),
        knex.raw('COALESCE(tcs.is_default_enabled, true) as is_default_enabled')
      )
      .orderBy('nc.name');
  }

  async getCategoryWithSubtypes(
    tenant: string,
    categoryId: number
  ): Promise<NotificationCategory & { subtypes: NotificationSubtype[] }> {
    const knex = await this.getTenantKnex();

    const db = tenantDb(knex, tenant);
    const categoryQuery = db.table('notification_categories as nc') as Knex.QueryBuilder<any, any>;
    db.tenantJoin(categoryQuery, 'tenant_notification_category_settings as tcs', 'tcs.category_id', 'nc.id', {
      type: 'left',
      tenantPredicate: 'literal',
    });

    const category = await categoryQuery
      .select(
        'nc.id',
        'nc.name',
        'nc.description',
        'nc.created_at',
        'nc.updated_at',
        knex.raw('COALESCE(tcs.is_enabled, true) as is_enabled'),
        knex.raw('COALESCE(tcs.is_default_enabled, true) as is_default_enabled')
      )
      .where('nc.id', categoryId)
      .first();

    if (!category) {
      throw new Error('Category not found');
    }

    const subtypesQuery = db.table('notification_subtypes as ns') as Knex.QueryBuilder<any, any>;
    db.tenantJoin(subtypesQuery, 'tenant_notification_subtype_settings as tss', 'tss.subtype_id', 'ns.id', {
      type: 'left',
      tenantPredicate: 'literal',
    });

    const subtypes = await subtypesQuery
      .select(
        'ns.id',
        'ns.category_id',
        'ns.name',
        'ns.description',
        'ns.created_at',
        'ns.updated_at',
        knex.raw('COALESCE(tss.is_enabled, true) as is_enabled'),
        knex.raw('COALESCE(tss.is_default_enabled, true) as is_default_enabled')
      )
      .where('ns.category_id', categoryId)
      .orderBy('ns.name');

    return { ...category, subtypes };
  }

  async updateCategory(
    tenant: string,
    id: number,
    category: Partial<Pick<NotificationCategory, 'is_enabled' | 'is_default_enabled'>>
  ): Promise<NotificationCategory> {
    const knex = await this.getTenantKnex();
    const db = tenantDb(knex, tenant);

    await db.table('tenant_notification_category_settings')
      .insert({
        tenant,
        category_id: id,
        is_enabled: category.is_enabled,
        is_default_enabled: category.is_default_enabled
      })
      .onConflict(['tenant', 'category_id'])
      .merge({
        is_enabled: category.is_enabled,
        is_default_enabled: category.is_default_enabled,
        updated_at: new Date().toISOString()
      });

    const query = db.table('notification_categories as nc') as Knex.QueryBuilder<any, any>;
    db.tenantJoin(query, 'tenant_notification_category_settings as tcs', 'tcs.category_id', 'nc.id', {
      type: 'left',
      tenantPredicate: 'literal',
    });

    const result = await query
      .select(
        'nc.id',
        'nc.name',
        'nc.description',
        'nc.created_at',
        'nc.updated_at',
        knex.raw('COALESCE(tcs.is_enabled, true) as is_enabled'),
        knex.raw('COALESCE(tcs.is_default_enabled, true) as is_default_enabled')
      )
      .where('nc.id', id)
      .first();

    return result;
  }

  async getUserPreferences(tenant: string, userId: string): Promise<UserNotificationPreference[]> {
    const knex = await this.getTenantKnex();
    return this.tenantScopedTable(knex, 'user_notification_preferences', tenant)
      .where({
        user_id: userId
      })
      .orderBy('id');
  }

  async updateUserPreference(
    tenant: string,
    userId: string,
    preference: Partial<UserNotificationPreference>
  ): Promise<UserNotificationPreference> {
    const knex = await this.getTenantKnex();

    if (!preference.subtype_id) {
      throw new Error('subtype_id is required');
    }

    const [updated] = await tenantDb(knex, tenant).table<any>('user_notification_preferences')
      .insert({
        tenant,
        user_id: userId,
        subtype_id: preference.subtype_id,
        is_enabled: preference.is_enabled ?? true
      })
      .onConflict(['tenant', 'user_id', 'subtype_id'])
      .merge({
        is_enabled: preference.is_enabled,
        updated_at: new Date().toISOString()
      })
      .returning('*') as UserNotificationPreference[];

    return updated;
  }

  async sendNotification(params: {
    tenant: string;
    /** Whose preference applies and who the log row belongs to. Null: neither. */
    userId: string | null;
    subtypeId: number;
    emailAddress: string;
    templateName: string;
    data: Record<string, any>;
    mailClass: import('@alga-psa/types').OutboundMailClass;
    boardId?: string;
    senderId?: string;
    /** The recipient's locale, for a recipient `userId` does not stand for. */
    locale?: SupportedLocale;
  }): Promise<EmailNotificationResult> {
    const knex = await this.getTenantKnex();

    const settings = await this.getSettings(params.tenant);
    if (!settings.is_enabled) {
      return { status: 'skipped', reason: 'Notifications are disabled for this tenant' };
    }

    // Rate limiting is now centralized in TenantEmailService.sendEmail()

    const subtype = await tenantDb(knex, params.tenant).table('notification_subtypes')
      .where({ id: params.subtypeId })
      .first();

    if (!subtype) {
      throw new Error('Notification subtype not found');
    }

    const subtypeSetting = await this.tenantScopedTable(knex, 'tenant_notification_subtype_settings', params.tenant)
      .where({ subtype_id: params.subtypeId })
      .first();

    const isSubtypeEnabled = subtypeSetting?.is_enabled ?? true;
    if (!isSubtypeEnabled) {
      return { status: 'skipped', reason: 'Notification subtype is disabled' };
    }

    const categorySetting = await this.tenantScopedTable(knex, 'tenant_notification_category_settings', params.tenant)
      .where({ category_id: subtype.category_id })
      .first();

    const isCategoryEnabled = categorySetting?.is_enabled ?? true;
    if (!isCategoryEnabled) {
      return { status: 'skipped', reason: 'Notification category is disabled' };
    }

    const preference = params.userId
      ? await this.tenantScopedTable(knex, 'user_notification_preferences', params.tenant)
        .where({
          user_id: params.userId,
          subtype_id: params.subtypeId
        })
        .first()
      : undefined;

    if (!resolveEmailPreferenceEnabled(settings.is_enabled, isCategoryEnabled, isSubtypeEnabled, preference?.is_enabled)) {
      return { status: 'skipped', reason: 'Email notification preference is disabled' };
    }

    // The log belongs to a user. A mail that stands for none is sent all the same: failing here
    // after the send would report it as failed and have the caller's retry mail it again.
    const log = async (entry: { subject: string; status: 'sent' | 'failed'; error_message: string | null }) => {
      if (!params.userId) return;
      await tenantDb(knex, params.tenant).table('notification_logs').insert({
        tenant: params.tenant,
        user_id: params.userId,
        subtype_id: params.subtypeId,
        email_address: params.emailAddress,
        ...entry
      });
    };

    try {
      const recipientLocale = params.locale ?? await this.resolveLocale(params.tenant, {
        email: params.emailAddress,
        userId: params.userId ?? undefined
      });

      const template = await this.getEffectiveTemplate(params.tenant, params.templateName, recipientLocale);
      const compiledSubject = await this.compileTemplate(template.subject, params.data);
      const compiledBody = await this.compileTemplate(template.html_content || '', params.data);

      const result = await this.outboundMail.send({
        to: params.emailAddress,
        tenantId: params.tenant,
        mailClass: params.mailClass,
        boardId: params.boardId,
        senderId: params.senderId,
        userId: params.userId ?? undefined,
        subject: compiledSubject,
        html: compiledBody,
        text: compiledBody.replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim(),
      });
      const success = result.status === 'sent';

      await log({
        subject: compiledSubject,
        status: success ? 'sent' : 'failed',
        error_message: success ? null : result.reason
      });

      if (result.status === 'failed') {
        throw new Error(result.reason);
      }
      return result;

    } catch (error) {
      await log({
        subject: 'Failed to send notification',
        status: 'failed',
        error_message: error instanceof Error ? error.message : 'Unknown error'
      });

      throw error;
    }
  }

  async getLogs(tenant: string, filters: {
    userId?: number;
    subtypeId?: number;
    status?: 'sent' | 'failed' | 'bounced';
    startDate?: string;
    endDate?: string;
  }): Promise<NotificationLog[]> {
    const knex = await this.getTenantKnex();

    const query = this.tenantScopedTable(knex, 'notification_logs', tenant)
      .orderBy('created_at', 'desc');

    if (filters.userId) {
      query.where('user_id', filters.userId);
    }

    if (filters.subtypeId) {
      query.where('subtype_id', filters.subtypeId);
    }

    if (filters.status) {
      query.where('status', filters.status);
    }

    if (filters.startDate) {
      query.where('created_at', '>=', filters.startDate);
    }

    if (filters.endDate) {
      query.where('created_at', '<=', filters.endDate);
    }

    return query;
  }
}

let instance: EmailNotificationService | undefined;

export function getEmailNotificationService(): EmailNotificationService {
  if (!instance) {
    instance = new EmailNotificationService();
  }
  return instance;
}
