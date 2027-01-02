'use server';

import { resolveEffectiveTimeZone, tenantDb, withTransaction } from '@alga-psa/db';
import process from 'node:process';
import type { Knex } from 'knex';
import logger from '@alga-psa/core/logger';

import { createTenantKnex, runWithTenant } from '../lib/db';
import { issueSurveyToken } from '@alga-psa/surveys/actions/surveyTokenService';
import { projectSurveyTemplateColumns } from '@alga-psa/surveys/lib/surveyFormSchema';
import { ratingDefaultLabelForLocale } from '@alga-psa/surveys/lib/ratingLabelLocale';
import { normalizeRatingConfig } from '@alga-psa/forms';
import {
  loadPublishedSurveyForm,
  templateProjection,
} from '@alga-psa/surveys/lib/surveyFormVersions';
import { TenantEmailService } from '@alga-psa/email';
import { AUTO_GENERATED_MAIL_HEADERS } from '@shared/lib/email/automatedMessage';
import { isValidEmail } from '@alga-psa/core';
import { LanguageAwareTemplateProcessor } from '@alga-psa/email';
import { resolveSurveyRecipientLocale } from '@alga-psa/surveys/lib/surveyRecipientLocale';
import { publishWorkflowEvent } from '../lib/eventBus/publishers';
import {
  buildSurveyReminderSentPayload,
  buildSurveySentPayload,
} from '@alga-psa/workflow-streams';
import {
  buildRatingButtonsHtml,
  buildRatingLinksText,
  buildRatingOptions,
  isCompactRatingScale,
} from './surveyRatingTiles';

const SURVEY_TEMPLATE_TABLE = 'survey_templates';
const SURVEY_INVITATION_TABLE = 'survey_invitations';
const TICKETS_TABLE = 'tickets';
const CLIENTS_TABLE = 'clients';
const CONTACTS_TABLE = 'contacts';
const USERS_TABLE = 'users';
const TENANTS_TABLE = 'tenants';
const SURVEY_EMAIL_TEMPLATE_CODE = 'SURVEY_TICKET_CLOSED';
const DEFAULT_TOKEN_TTL_HOURS = 24 * 7; // 7 days

type TemplateRow = {
  template_id: string;
  tenant: string;
  template_name: string;
  is_default: boolean;
  enabled: boolean;
  rating_type: string;
  rating_scale: number;
  rating_labels: Record<string, string> | string | null;
  prompt_text: string;
  comment_prompt: string;
  thank_you_text: string;
};

type InvitationRow = {
  invitation_id: string;
  tenant: string;
  ticket_id: string | null;
  project_id: string | null;
  client_id: string | null;
  contact_id: string | null;
  template_id: string;
  /** The form version this invitation was sent against (A1). */
  form_version_id: string | null;
  survey_token_hash: string;
  token_expires_at: Date | string;
  sent_at?: Date | string | null;
  responded?: boolean;
};

type SubjectRow = {
  subject_id: string;
  subject_number: string | null;
  title: string | null;
  client_id: string | null;
  contact_name_id: string | null;
  board_id?: string | null;
  assigned_to: string | null;
  client_name?: string | null;
  technician_first_name?: string | null;
  technician_last_name?: string | null;
  closed_at?: Date | string | null;
};

type ContactRow = {
  contact_name_id: string;
  full_name: string | null;
  email: string | null;
};

type TenantRow = {
  tenant: string;
  client_name?: string | null;
  name?: string | null;
};

export type SendSurveyInvitationParams = {
  tenantId: string;
  templateId?: string;
  clientId?: string | null;
  contactId?: string | null;
  locale?: string;
  actorUserId?: string;
} & ({ ticketId: string; projectId?: never } | { projectId: string; ticketId?: never });

export interface SendSurveyInvitationResult {
  invitationId: string;
  surveyUrl: string;
  expiresAt: Date;
  contactEmail: string;
}

export async function sendSurveyInvitation(params: SendSurveyInvitationParams): Promise<SendSurveyInvitationResult> {
  if (Boolean(params.ticketId) === Boolean(params.projectId)) throw new Error('Exactly one survey subject is required');
  const isProject = Boolean(params.projectId);
  const subjectId = params.projectId ?? params.ticketId!;
  const subjectColumn = isProject ? 'project_id' : 'ticket_id';
  const subjectIds = isProject ? { projectId: subjectId } : { ticketId: subjectId };
  return runWithTenant(params.tenantId, async () => {
    logger.info('[SurveyService] sendSurveyInvitation invoked', {
      tenantId: params.tenantId,
      ...subjectIds,
      templateId: params.templateId,
    });

    const { knex } = await createTenantKnex();
    const now = new Date();
    const expiresAt = addHours(now, DEFAULT_TOKEN_TTL_HOURS);
    const { plainToken, hashedToken } = issueSurveyToken();

    const {
      invitation,
      template,
      form,
      contact,
      subject,
      tenant,
      reminderNumber,
    } = await withTransaction(knex, async (trx) => {

      const templateRow = await loadTemplate(trx, params.tenantId, params.templateId);
      // The version live right now; the invitation pins it, so a publish
      // between send and answer cannot change the question under the visitor.
      const publishedForm = await loadPublishedSurveyForm(
        trx,
        params.tenantId,
        templateRow.template_id
      );

      const subjectRow = await loadSubject(trx, params.tenantId, subjectId, isProject);

      if (!subjectRow) {
        throw new Error(`${isProject ? 'Project' : 'Ticket'} not found for survey invitation`);
      }

      const resolvedClientId = params.clientId ?? subjectRow.client_id ?? null;
      const resolvedContactId = params.contactId ?? subjectRow.contact_name_id ?? null;

      const contactRow = resolvedContactId
        ? await loadContact(trx, params.tenantId, resolvedContactId)
        : null;

      if (!contactRow || !isValidEmail(contactRow.email)) {
        throw new Error('Survey invitations require an active contact with an email address');
      }

      const tenantRow = await loadTenant(trx, params.tenantId);

      const [{ count: previousCountRaw } = { count: 0 }] = (await tenantDb(trx, params.tenantId)
        .table(SURVEY_INVITATION_TABLE)
        .where({
          [subjectColumn]: subjectRow.subject_id,
          template_id: templateRow.template_id,
          contact_id: contactRow.contact_name_id,
        })
        .count<{ count: string | number }[]>({ count: '*' })) as unknown as Array<{ count: string | number }>;
      const previousCount =
        typeof previousCountRaw === 'number' ? previousCountRaw : Number.parseInt(String(previousCountRaw), 10) || 0;
      const nextReminderNumber = previousCount + 1;

      const [invitationRow] = await tenantDb(trx, params.tenantId)
        .table<InvitationRow>(SURVEY_INVITATION_TABLE)
        .insert({
          tenant: params.tenantId,
          [subjectColumn]: subjectRow.subject_id,
          client_id: resolvedClientId,
          contact_id: contactRow.contact_name_id,
          template_id: templateRow.template_id,
          form_version_id: publishedForm?.versionId ?? null,
          survey_token_hash: hashedToken,
          token_expires_at: expiresAt,
          sent_at: trx.fn.now(),
          responded: false,
        })
        .returning('*');

      if (!invitationRow) {
        throw new Error('Failed to persist survey invitation');
      }

      return {
        invitation: invitationRow,
        template: templateRow,
        form: publishedForm,
        contact: contactRow,
        subject: subjectRow,
        tenant: tenantRow,
        reminderNumber: nextReminderNumber,
      };
    });

    const surveyUrl = buildSurveyUrl(plainToken);
    // The marks in the email come from the pinned version's rating block, not
    // from the template's current columns: one version end to end. With no
    // version (a template that predates the designer and has not published
    // yet) the columns are the same values, so nothing changes.
    const projected = form
      ? projectSurveyTemplateColumns(form.schema, templateProjection(template))
      : templateProjection(template);
    const technicianName = formatFullName(subject.technician_first_name, subject.technician_last_name);
    const tenantDisplayName = tenant?.client_name || tenant?.name || 'Your Team';
    // Resolve contact locale when caller didn't pass one — surveys always go to
    // client-portal contacts, so the client-portal hierarchy (client default →
    // client portal default → tenant default → 'en') applies. The shared rule,
    // off the invitation's own client, so the respond page the email links to
    // lands on the very same language.
    const locale = params.locale
      ?? (contact.email
        ? await resolveSurveyRecipientLocale(params.tenantId, {
            email: contact.email,
            clientId: invitation.client_id,
          })
        : undefined);
    // Date only, in the tenant's own zone when one is configured: a timestamp
    // read by a client contact is about the day the work closed, and an ISO
    // string in their inbox was the defect this replaces. The language comes
    // from the row the lookup picks, not from the requested locale — a tenant
    // with an English-only copy must not get "12 mai 2026" in an English body.
    const closedAtTimeZone = await resolveEffectiveTimeZone(knex, params.tenantId);
    const closedAtKey = isProject ? 'project_closed_at' : 'ticket_closed_at';
    // Everything that depends on the language the body is written in, derived
    // once the lookup has picked the row. The score labels belong here: a label
    // the author never worded is still OUR English wording, and it is now
    // printed under the tile, so it is translated into the row's language
    // rather than handing "Very Poor" to a German MSP's clients.
    const languageData = async (templateLanguage: string): Promise<Record<string, unknown>> => {
      const labels = normalizeRatingConfig(
        {
          type: projected.ratingType,
          scale: projected.ratingScale,
          labels: projected.ratingLabels,
        },
        await ratingDefaultLabelForLocale(templateLanguage),
      ).labels ?? {};
      const options = buildRatingOptions(surveyUrl, projected.ratingScale, projected.ratingType, labels);
      return {
        [closedAtKey]: subject.closed_at
          ? formatClosedDate(subject.closed_at, templateLanguage, closedAtTimeZone)
          : '',
        rating_labels: labels,
        rating_options: options,
        rating_low_label: options[0]?.label ?? '',
        rating_high_label: options[options.length - 1]?.label ?? '',
        rating_buttons_html: buildRatingButtonsHtml(options, projected.ratingScale),
        rating_links_text: buildRatingLinksText(options),
      };
    };

    const templateData = {
      tenant_name: tenantDisplayName,
      ...(isProject ? { project_number: subject.subject_number ?? subject.subject_id, project_name: subject.title ?? '' }
        : { ticket_number: subject.subject_number ?? subject.subject_id, ticket_subject: subject.title ?? '' }),
      technician_name: technicianName ?? '',
      survey_url: surveyUrl,
      rating_scale: projected.ratingScale,
      rating_type: projected.ratingType,
      rating_compact: isCompactRatingScale(projected.ratingScale),
      prompt_text: projected.promptText,
      comment_prompt: projected.commentPrompt,
      thank_you_text: projected.thankYouText,
      contact_name: contact.full_name ?? '',
      company_name: subject.client_name ?? '',
      expires_at: expiresAt.toISOString(),
    };

    if (!contact.email) {
      throw new Error(
        `sendSurveyInvitation: contact ${contact.contact_name_id} has no email address`
      );
    }

    if (!isValidEmail(contact.email)) {
      throw new Error(
        `sendSurveyInvitation: contact ${contact.contact_name_id} has invalid email address`
      );
    }

    try {
      const processor = new LanguageAwareTemplateProcessor(
        knex,
        isProject ? 'SURVEY_PROJECT_CLOSED' : SURVEY_EMAIL_TEMPLATE_CODE,
        languageData,
      );
      const renderedTemplate = await processor.process({ tenantId: params.tenantId, locale, templateData });
      const emailService = TenantEmailService.getInstance(params.tenantId);

      // TODO: Queue invitation delivery through Temporal survey workflow once available.
      const sendResult = await emailService.sendEmail({
        mailClass: 'survey',
        ...(!isProject && subject.board_id ? { boardId: subject.board_id } : {}),
        to: contact.email,
        tenantId: params.tenantId,
        renderedTemplate,
        locale,
        // RFC 3834: survey invitations are auto-generated; suppress recipient auto-replies.
        headers: { ...AUTO_GENERATED_MAIL_HEADERS },
      });

      if (!sendResult.success) {
        throw new Error(sendResult.error || 'Failed to send survey invitation email');
      }

    } catch (error) {
      logger.error('[SurveyService] Failed to send survey invitation email', {
        tenantId: params.tenantId,
        ...subjectIds,
        contactId: contact.contact_name_id,
        error: error instanceof Error ? error.message : 'Unknown error',
      });

      await removeInvitationSafe(params.tenantId, invitation.invitation_id);
      throw error;
    }

    const workflowCtx = {
      tenantId: params.tenantId,
      occurredAt: new Date(),
      actor: params.actorUserId ? ({ actorType: 'USER', actorUserId: params.actorUserId } as const) : ({ actorType: 'SYSTEM' } as const),
    };

    try {
      await publishWorkflowEvent({
        eventType: 'SURVEY_SENT',
        payload: buildSurveySentPayload({
          surveyId: invitation.invitation_id,
          surveyType: 'csat',
          recipientId: contact.contact_name_id,
          ...subjectIds,
          sentAt: new Date().toISOString(),
          channel: 'email',
          templateId: template.template_id,
        }),
        ctx: {
          ...workflowCtx,
          idempotencyKey: `survey_sent:${params.tenantId}:${invitation.invitation_id}`,
        },
      });

      if (reminderNumber > 1) {
        await publishWorkflowEvent({
          eventType: 'SURVEY_REMINDER_SENT',
          payload: buildSurveyReminderSentPayload({
            surveyId: invitation.invitation_id,
            recipientId: contact.contact_name_id,
            ...subjectIds,
            sentAt: new Date().toISOString(),
            channel: 'email',
            reminderNumber,
          }),
          ctx: {
            ...workflowCtx,
            idempotencyKey: `survey_reminder:${params.tenantId}:${invitation.invitation_id}`,
          },
        });
      }
    } catch (error) {
      logger.warn('[SurveyService] Failed to publish workflow survey events', {
        tenantId: params.tenantId,
        ...subjectIds,
        invitationId: invitation.invitation_id,
        error: error instanceof Error ? error.message : String(error),
      });
    }

    return {
      invitationId: invitation.invitation_id,
      surveyUrl,
      expiresAt,
      contactEmail: contact.email ?? '',
    };
  });
}

async function loadTemplate(
  knex: Knex | Knex.Transaction,
  tenantId: string,
  templateId?: string
): Promise<TemplateRow> {
  if (templateId) {
    const template = await tenantDb(knex, tenantId).table<TemplateRow>(SURVEY_TEMPLATE_TABLE)
      .where({ template_id: templateId })
      .andWhere({ enabled: true })
      .first();

    if (!template) {
      throw new Error('Survey template not found or disabled');
    }
    return template;
  }

  const template = await tenantDb(knex, tenantId).table<TemplateRow>(SURVEY_TEMPLATE_TABLE)
    .where({ enabled: true })
    .orderBy([{ column: 'is_default', order: 'desc' }, { column: 'created_at', order: 'asc' }])
    .first();

  if (!template) {
    throw new Error('No enabled survey template found for tenant');
  }

  return template;
}

async function loadSubject(
  knex: Knex | Knex.Transaction,
  tenantId: string,
  subjectId: string,
  isProject: boolean
): Promise<SubjectRow | null> {
  const db = tenantDb(knex, tenantId);
  const query = db.table<SubjectRow>(`${isProject ? 'projects' : TICKETS_TABLE} as t`);

  db.tenantJoin(query, `${CLIENTS_TABLE} as c`, 't.client_id', 'c.client_id', {
    type: 'left',
    rootTenantColumn: 't.tenant',
  });
  db.tenantJoin(query, `${USERS_TABLE} as u`, 't.assigned_to', 'u.user_id', {
    type: 'left',
    rootTenantColumn: 't.tenant',
  });

  return query
    .select(
      `t.${isProject ? 'project_id' : 'ticket_id'} as subject_id`,
      `t.${isProject ? 'project_number' : 'ticket_number'} as subject_number`,
      `t.${isProject ? 'project_name' : 'title'} as title`,
      't.client_id',
      't.contact_name_id',
      ...(!isProject ? ['t.board_id'] : []),
      't.assigned_to',
      isProject
        ? knex.raw('t.completion_timestamps[cardinality(t.completion_timestamps)] as closed_at')
        : 't.closed_at',
      'c.client_name',
      'u.first_name as technician_first_name',
      'u.last_name as technician_last_name'
    )
    .where(`t.${isProject ? 'project_id' : 'ticket_id'}`, subjectId)
    .first();
}

async function loadContact(
  knex: Knex | Knex.Transaction,
  tenantId: string,
  contactId: string
): Promise<ContactRow | null> {
  const result = await tenantDb(knex, tenantId).table<ContactRow>(CONTACTS_TABLE)
    .select('contact_name_id', 'full_name', 'email')
    .where('contact_name_id', contactId)
    .first();
  return result || null;
}

async function loadTenant(knex: Knex | Knex.Transaction, tenantId: string): Promise<TenantRow | null> {
  const result = await tenantDb(knex, tenantId).table<TenantRow>(TENANTS_TABLE)
    .select('tenant', 'client_name')
    .first();
  return result || null;
}

async function removeInvitationSafe(tenantId: string, invitationId: string): Promise<void> {
  await runWithTenant(tenantId, async () => {
    const { knex } = await createTenantKnex();
    await tenantDb(knex, tenantId).table(SURVEY_INVITATION_TABLE)
      .where({ invitation_id: invitationId })
      .del()
      .catch(() => undefined);
  });
}

function buildSurveyUrl(token: string): string {
  const baseUrl = getBaseUrl();
  return `${baseUrl}/surveys/respond/${encodeURIComponent(token)}`;
}

function formatFullName(first?: string | null, last?: string | null): string | null {
  const parts = [first, last].filter(Boolean);
  if (parts.length === 0) {
    return null;
  }
  return parts.join(' ');
}

/**
 * Date only, in the language the email is actually written in and in the
 * tenant's configured zone (UTC when it has none) — never the host's.
 */
function formatClosedDate(value: Date | string, locale: string | undefined, timeZone: string): string {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  try {
    return new Intl.DateTimeFormat(locale || 'en', {
      year: 'numeric',
      month: 'long',
      day: 'numeric',
      timeZone,
    }).format(date);
  } catch {
    return date.toISOString().slice(0, 10);
  }
}

function addHours(date: Date, hours: number): Date {
  return new Date(date.getTime() + hours * 60 * 60 * 1000);
}

// LEVERAGE: pattern tenant-link-context — hand-built tenant-facing base URL for client-recipient links (/surveys/respond is not surface-routable by path, left canonical).
function getBaseUrl(): string {
  const envUrl = process.env.DOMAIN || process.env.NEXTAUTH_URL || 'http://localhost:3000';
  const trimmed = envUrl.trim();
  if (/^https?:\/\//i.test(trimmed)) {
    return trimmed.endsWith('/') ? trimmed.slice(0, -1) : trimmed;
  }
  const normalised = `https://${trimmed}`;
  return normalised.endsWith('/') ? normalised.slice(0, -1) : normalised;
}
