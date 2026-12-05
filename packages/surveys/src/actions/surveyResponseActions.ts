'use server';

import { tenantDb, withTransaction } from '@alga-psa/db';
import { z } from 'zod';

import { createTenantKnex, runWithTenant } from '@alga-psa/db';
import {
  hashSurveyToken,
  resolveSurveyTenantFromToken,
  type SurveyInvitationDetails,
} from './surveyTokenService';
import { publishEvent, publishWorkflowEvent } from '@alga-psa/event-bus/publishers';
import logger from '@alga-psa/core/logger';
import {
  buildCsatAlertTriggeredPayload,
  buildSurveyResponseReceivedPayload,
} from '@alga-psa/workflow-streams';
import {
  actionError,
  actionErrorFromValidationIssue,
  type ActionMessageError,
} from '@alga-psa/ui/lib/errorHandling';
import { localizeActionError } from '@alga-psa/auth';
import { validateFormAnswers } from '@alga-psa/forms';
import { isNegativeRating, negativeRatingThreshold } from '../lib/negativeRating';
import {
  getSurveyCommentElement,
  getSurveyRatingElement,
} from '../lib/surveyFormSchema';

const SURVEY_INVITATIONS_TABLE = 'survey_invitations';
const SURVEY_RESPONSES_TABLE = 'survey_responses';
const TICKETS_TABLE = 'tickets';
const CLIENTS_TABLE = 'clients';
const CONTACTS_TABLE = 'contacts';

const submitResponseSchema = z.object({
  token: z.string().min(1),
  rating: z.number().int(),
  comment: z
    .string()
    .trim()
    .max(4000)
    .optional(),
  /**
   * Every answer the designed form collected, keyed by element. The score and
   * the bound comment are also sent on their own keys, because `rating` and
   * `comment` stay real columns that every existing reader depends on.
   */
  answers: z.record(z.string(), z.unknown()).optional(),
});

export type SubmitSurveyResponseInput = z.input<typeof submitResponseSchema>;

export type SubmitSurveyResponseResult = {
  responseId: string;
};

export type SurveyResponseActionError = ActionMessageError;

export type SurveyInvitationView = {
  invitationId: string;
  templateId: string;
  ticketId?: string;
  projectId?: string;
  clientId: string | null;
  contactId: string | null;
  tokenExpiresAt: Date;
  template: SurveyInvitationDetails['template'];
  /** The pinned form version the respond page renders (A1). */
  form: SurveyInvitationDetails['form'];
  /** What the survey is about, for the author's own placeholders. */
  subject: SurveyInvitationDetails['subject'];
};

type ResponseRow = {
  response_id: string;
  tenant: string;
  ticket_id: string | null;
  project_id: string | null;
  client_id: string | null;
  contact_id: string | null;
  template_id: string;
  rating: number;
  /** The scale the rating was given on — what makes the negative rule scale-aware. */
  rating_scale: number;
  comment: string | null;
  /** The form version answered, so a later publish never re-reads old answers. */
  form_version_id: string | null;
  /** Every answer the designed form collected, keyed by element. */
  answers: Record<string, unknown> | string | null;
  survey_token_hash: string;
  token_expires_at: Date | string;
  submitted_at: Date | string;
  response_time_seconds: number | null;
};

type InvitationRow = {
  invitation_id: string;
  tenant: string;
  form_version_id: string | null;
  survey_token_hash: string;
  ticket_id: string | null;
  project_id: string | null;
  client_id: string | null;
  contact_id: string | null;
  template_id: string;
  sent_at: Date | string | null;
  responded: boolean;
};

type SubjectRow = {
  subject_id: string;
  subject_number: string | null;
  client_id: string | null;
  contact_name_id: string | null;
  assigned_to: string | null;
  client_name?: string | null;
  contact_name?: string | null;
};

function isSurveyResponseActionError(value: unknown): value is SurveyResponseActionError {
  return Boolean(
    value &&
    typeof value === 'object' &&
    typeof (value as { actionError?: unknown }).actionError === 'string'
  );
}

function surveyResponseActionErrorFrom(error: unknown): SurveyResponseActionError | null {
  if (isSurveyResponseActionError(error)) {
    return error;
  }

  if (error instanceof z.ZodError) {
    const firstIssue = error.issues[0];
    return firstIssue?.message
      ? actionErrorFromValidationIssue(firstIssue)
      : actionError(
          'Survey response data is invalid. Please review your feedback and try again.',
          'msp/surveys:errors.response.invalidData',
        );
  }

  if (error instanceof Error) {
    const message = error.message;
    if (
      message === 'Survey token is required.' ||
      message === 'Invalid or expired survey token.' ||
      message === 'Survey token has expired.' ||
      message === 'Survey already completed.' ||
      message === 'Survey has already been completed' ||
      message === 'Survey invitation not found for token'
    ) {
      return actionError('This feedback link is no longer valid or has already been used.', 'msp/surveys:errors.response.linkInvalidOrUsed');
    }
    if (message === 'Rating is outside the allowed range for this survey') {
      return actionError('Select a rating from the choices shown before submitting.', 'msp/surveys:errors.response.ratingRequired');
    }
    if (error instanceof SurveyAnswerValidationError) {
      return actionError(
        `Please review your answer to "${error.fieldLabel}" and try again.`,
        'msp/surveys:errors.response.answerInvalid',
        { field: error.fieldLabel },
      );
    }
  }

  const dbError = error as { code?: string; column?: string };
  if (dbError?.code === '22P02') {
    return actionError('This feedback link is invalid or expired.', 'msp/surveys:errors.response.linkInvalidOrExpired');
  }
  if (dbError?.code === '23502') {
    return dbError.column
      ? actionError(
          `Missing required feedback field: ${dbError.column}.`,
          'msp/surveys:errors.response.missingFieldNamed',
          { field: dbError.column },
        )
      : actionError('Missing required feedback field.', 'msp/surveys:errors.response.missingField');
  }
  if (dbError?.code === '23503') {
    return actionError('This feedback link is no longer connected to an active ticket. Please contact your technician.', 'msp/surveys:errors.response.ticketInactive');
  }
  if (dbError?.code === '23505') {
    return actionError('This survey has already been completed.', 'msp/surveys:errors.response.alreadyCompleted');
  }

  return null;
}

export async function getSurveyInvitationForToken(token: string): Promise<SurveyInvitationView> {
  const { tenant, invitation } = await resolveSurveyTenantFromToken(token);

  await runWithTenant(tenant, async () => {
    const { knex } = await createTenantKnex();

    await tenantDb(knex, tenant).table(SURVEY_INVITATIONS_TABLE)
      .where({
        invitation_id: invitation.invitationId,
      })
      .whereNull('opened_at')
      .update({ opened_at: knex.fn.now() })
      .catch(() => undefined);
  });

  return {
    invitationId: invitation.invitationId,
    templateId: invitation.templateId,
    ticketId: invitation.ticketId,
    projectId: invitation.projectId,
    clientId: invitation.clientId,
    contactId: invitation.contactId,
    tokenExpiresAt: invitation.tokenExpiresAt,
    template: invitation.template,
    form: invitation.form,
    subject: invitation.subject,
  };
}

export async function submitSurveyResponse(input: SubmitSurveyResponseInput): Promise<SubmitSurveyResponseResult | SurveyResponseActionError> {
  try {
    return await submitSurveyResponseInternal(input);
  } catch (error) {
    const expected = surveyResponseActionErrorFrom(error);
    // Anonymous token flow: no session, so this never passes through withAuth.
    // Localize at its own return instead, off the visitor's cookie / Accept-Language.
    if (expected) return await localizeActionError(expected);
    throw error;
  }
}

async function submitSurveyResponseInternal(input: SubmitSurveyResponseInput): Promise<SubmitSurveyResponseResult> {
  const parsed = submitResponseSchema.parse(input);
  const trimmedComment = parsed.comment?.trim();
  const comment = trimmedComment && trimmedComment.length > 0 ? trimmedComment : null;

  const { tenant, invitation } = await resolveSurveyTenantFromToken(parsed.token);

  if (parsed.rating < 1 || parsed.rating > invitation.template.ratingScale) {
    throw new Error('Rating is outside the allowed range for this survey');
  }

  // Validated against the version the invitation pinned, not the template's
  // current form: required answers, the form's own conditions, and choices
  // that were actually offered.
  const answers = resolveSubmittedAnswers(invitation, parsed);

  const hashedToken = hashSurveyToken(parsed.token);

  const { response, subject } = await runWithTenant(tenant, async () => {
    const { knex } = await createTenantKnex();

    return withTransaction(knex, async (trx) => {
      const db = tenantDb(trx, tenant);
      const invitationRow = await db.table<InvitationRow>(SURVEY_INVITATIONS_TABLE)
        .where({
          invitation_id: invitation.invitationId,
          survey_token_hash: hashedToken,
        })
        .forUpdate()
        .first();

      if (!invitationRow) {
        throw new Error('Survey invitation not found for token');
      }

      if (invitationRow.responded) {
        throw new Error('Survey has already been completed');
      }

      const sentAt = invitationRow.sent_at ? toDate(invitationRow.sent_at) : null;
      const responseTimeSeconds = sentAt ? calculateSecondsBetween(sentAt, new Date()) : null;

      const [responseRow] = await db.table<ResponseRow>(SURVEY_RESPONSES_TABLE)
        .insert({
          tenant,
          template_id: invitation.templateId,
          ticket_id: invitationRow.ticket_id,
          project_id: invitationRow.project_id,
          client_id: invitation.clientId ?? invitationRow.client_id,
          contact_id: invitation.contactId ?? invitationRow.contact_id,
          rating: parsed.rating,
          // The scale of the version this invitation pinned, not the
          // template's current one (A1).
          rating_scale: invitation.template.ratingScale,
          form_version_id: invitation.form?.versionId ?? null,
          answers: answers ? JSON.stringify(answers) : null,
          comment,
          survey_token_hash: hashedToken,
          token_expires_at: invitation.tokenExpiresAt,
          response_time_seconds: responseTimeSeconds,
        })
        .returning('*');

      if (!responseRow) {
        throw new Error('Survey response insert completed without returning a record.');
      }

      await db.table(SURVEY_INVITATIONS_TABLE)
        .where({ invitation_id: invitation.invitationId })
        .update({
          responded: true,
          responded_at: trx.fn.now(),
        });

      const isProject = Boolean(invitationRow.project_id);
      const subjectTable = isProject ? 'projects' : TICKETS_TABLE;
      const idColumn = isProject ? 'project_id' : 'ticket_id';
      const numberColumn = isProject ? 'project_number' : 'ticket_number';
      const subjectQuery = db.table<SubjectRow>(`${subjectTable} as t`);
      db.tenantJoin(subjectQuery, `${CLIENTS_TABLE} as c`, 't.client_id', 'c.client_id', {
        type: 'left',
        rootTenantColumn: 't.tenant',
      });
      db.tenantJoin(subjectQuery, `${CONTACTS_TABLE} as co`, 't.contact_name_id', 'co.contact_name_id', {
        type: 'left',
        rootTenantColumn: 't.tenant',
      });

      const subjectRow = await subjectQuery
        .select(
          `t.${idColumn} as subject_id`,
          `t.${numberColumn} as subject_number`,
          't.client_id',
          't.contact_name_id',
          't.assigned_to',
          'c.client_name',
          'co.full_name as contact_name'
        )
        .where(`t.${idColumn}`, invitationRow.project_id ?? invitationRow.ticket_id)
        .first();

      return { response: responseRow, subject: subjectRow ?? null };
    });
  });

  const subjectIds = response.project_id ? { projectId: response.project_id } : { ticketId: response.ticket_id! };
  await publishEvent({
    eventType: 'SURVEY_RESPONSE_SUBMITTED',
    payload: {
      tenantId: tenant,
      responseId: response.response_id,
      ...subjectIds,
      companyId: response.client_id ?? undefined,
      rating: response.rating,
      hasComment: Boolean(response.comment),
    },
  });

  if (isNegativeRating(response.rating, invitation.template.ratingScale)) {
    await publishEvent({
      eventType: 'SURVEY_NEGATIVE_RESPONSE',
      payload: {
        tenantId: tenant,
        responseId: response.response_id,
        ...subjectIds,
        ...(response.project_id
          ? { projectNumber: subject?.subject_number ?? response.project_id }
          : { ticketNumber: subject?.subject_number ?? response.ticket_id! }),
        companyId: response.client_id ?? undefined,
        companyName: subject?.client_name ?? undefined,
        contactName: subject?.contact_name ?? undefined,
        rating: response.rating,
        comment: response.comment ?? undefined,
        assignedTo: subject?.assigned_to ?? undefined,
      },
    });
  }

  try {
    const respondedAt = toDate(response.submitted_at).toISOString();
    const recipientId = invitation.contactId ?? response.contact_id ?? invitation.ticketId ?? invitation.projectId ?? invitation.invitationId;

    await publishWorkflowEvent({
      eventType: 'SURVEY_RESPONSE_RECEIVED',
      payload: buildSurveyResponseReceivedPayload({
        surveyId: invitation.invitationId,
        responseId: response.response_id,
        recipientId,
        ...subjectIds,
        respondedAt,
        score: response.rating,
        ...(response.comment ? { comment: response.comment } : {}),
      }),
      ctx: {
        tenantId: tenant,
        occurredAt: respondedAt,
        actor: invitation.contactId
          ? { actorType: 'CONTACT', actorContactId: invitation.contactId }
          : { actorType: 'SYSTEM' },
        idempotencyKey: `survey_response_received:${tenant}:${response.response_id}`,
      },
    });

    if (isNegativeRating(response.rating, invitation.template.ratingScale)) {
      const assignedTo = subject?.assigned_to ?? undefined;
      await publishWorkflowEvent({
        eventType: 'CSAT_ALERT_TRIGGERED',
        payload: buildCsatAlertTriggeredPayload({
          window: 'daily',
          score: response.rating,
          threshold: negativeRatingThreshold(invitation.template.ratingScale),
          triggeredAt: respondedAt,
          scopeType: assignedTo ? 'agent' : 'org',
          ...(assignedTo ? { scopeId: assignedTo } : {}),
        }),
        ctx: {
          tenantId: tenant,
          occurredAt: respondedAt,
          actor: invitation.contactId
            ? { actorType: 'CONTACT', actorContactId: invitation.contactId }
            : { actorType: 'SYSTEM' },
          idempotencyKey: `csat_alert_triggered:${tenant}:${response.response_id}`,
        },
      });
    }
  } catch (error) {
    logger.warn('[SurveyResponseActions] Failed to publish workflow survey events', {
      tenant,
      invitationId: invitation.invitationId,
      responseId: response.response_id,
      error: error instanceof Error ? error.message : String(error),
    });
  }

  return { responseId: response.response_id };
}

/**
 * The answers to store, refusing a submission the pinned schema does not
 * accept. The score and the bound comment are folded in from their own inputs,
 * because the page may send them either way and the columns are what every
 * existing reader reads.
 */
function resolveSubmittedAnswers(
  invitation: SurveyInvitationDetails,
  parsed: z.output<typeof submitResponseSchema>,
): Record<string, unknown> | null {
  const schema = invitation.form?.schema;
  if (!schema) {
    return parsed.answers && Object.keys(parsed.answers).length > 0 ? parsed.answers : null;
  }

  const ratingElement = getSurveyRatingElement(schema.fields);
  const commentElement = getSurveyCommentElement(schema.fields);
  const comment = parsed.comment?.trim();

  const submitted: Record<string, unknown> = { ...(parsed.answers ?? {}) };
  if (ratingElement) {
    submitted[ratingElement.key] = parsed.rating;
  }
  if (commentElement && !(commentElement.key in submitted)) {
    submitted[commentElement.key] = comment && comment.length > 0 ? comment : '';
  }

  const result = validateFormAnswers({ schema, answers: submitted });
  if (result.issues.length > 0) {
    const first = result.issues[0]!;
    throw new SurveyAnswerValidationError(first.label, first.issue.rule);
  }
  return result.answers;
}

/** A submission the pinned schema refused; the label names the question. */
class SurveyAnswerValidationError extends Error {
  readonly fieldLabel: string;

  constructor(fieldLabel: string, rule: string) {
    super(`Survey answer for "${fieldLabel}" is not valid (${rule})`);
    this.name = 'SurveyAnswerValidationError';
    this.fieldLabel = fieldLabel;
  }
}

function calculateSecondsBetween(start: Date, end: Date): number {
  const diff = Math.floor((end.getTime() - start.getTime()) / 1000);
  return diff >= 0 ? diff : 0;
}

function toDate(input: Date | string): Date {
  return input instanceof Date ? input : new Date(input);
}
