import { createHash, randomBytes } from 'crypto';

import logger from '@alga-psa/core/logger';
import { getAdminConnection } from '@alga-psa/db/admin';

import { createTenantKnex, runWithTenant, tenantDb } from '@alga-psa/db';
import { publishWorkflowEvent } from '@alga-psa/event-bus/publishers';
import { buildSurveyExpiredPayload } from '@alga-psa/workflow-streams';
import type { BasicFormSchema } from '@alga-psa/forms';

import { projectSurveyTemplateColumns } from '../lib/surveyFormSchema';
import {
  resolveInvitationSurveyForm,
  templateProjection,
  type SurveyFormVersion,
} from '../lib/surveyFormVersions';

type InvitationLookupRow = {
  tenant: string;
  invitation_id: string;
};

type InvitationDetailRow = {
  invitation_id: string;
  tenant: string;
  template_id: string;
  form_version_id: string | null;
  ticket_id: string | null;
  project_id: string | null;
  client_id: string | null;
  contact_id: string | null;
  token_expires_at: Date | string;
  responded: boolean;
  responded_at: Date | string | null;
  opened_at: Date | string | null;
  prompt_text: string;
  comment_prompt: string;
  thank_you_text: string;
  rating_type: string;
  rating_scale: number;
  rating_labels: unknown;
};

export interface SurveyInvitationDetails {
  invitationId: string;
  tenant: string;
  templateId: string;
  /**
   * The form version this invitation was sent against, and the schema the
   * respond page renders and the submit validates. An invitation sent before
   * the designer pinned nothing and resolves to version 1 (A1).
   */
  form: {
    versionId: string | null;
    versionNumber: number | null;
    schema: BasicFormSchema;
  } | null;
  ticketId?: string;
  projectId?: string;
  clientId: string | null;
  contactId: string | null;
  tokenExpiresAt: Date;
  responded: boolean;
  respondedAt: Date | null;
  openedAt: Date | null;
  template: {
    promptText: string;
    commentPrompt: string;
    thankYouText: string;
    ratingType: string;
    ratingScale: number;
    ratingLabels: Record<string, string>;
  };
}

export interface ResolvedSurveyInvitation {
  tenant: string;
  invitation: SurveyInvitationDetails;
}

const SURVEY_INVITATIONS_TABLE = 'survey_invitations';
const SURVEY_TEMPLATES_TABLE = 'survey_templates';
const SURVEY_TOKEN_DISCOVERY_TENANT = '__survey_public_token_discovery__';
const SURVEY_TOKEN_DISCOVERY_REASON = 'tenant discovery for public survey token lookup';

export function issueSurveyToken(): { plainToken: string; hashedToken: string } {
  const plainToken = randomBytes(32).toString('base64url');

  return {
    plainToken,
    hashedToken: hashSurveyToken(plainToken),
  } as const;
}

export function hashSurveyToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('base64url');
}

export async function resolveSurveyTenantFromToken(token: string): Promise<ResolvedSurveyInvitation> {
  if (!token) {
    throw new Error('Survey token is required.');
  }

  const hashedToken = hashSurveyToken(token);
  const admin = await getAdminConnection();

  const lookup = await tenantDb(admin, SURVEY_TOKEN_DISCOVERY_TENANT)
    .unscoped<InvitationLookupRow>(SURVEY_INVITATIONS_TABLE, SURVEY_TOKEN_DISCOVERY_REASON)
    .select(['tenant', 'invitation_id'])
    .where('survey_token_hash', hashedToken)
    .first();

  if (!lookup || typeof lookup.tenant !== 'string') {
    throw new Error('Invalid or expired survey token.');
  }

  const tenantId = lookup.tenant;

  const resolved = await runWithTenant<{
    row: InvitationDetailRow | undefined;
    form: SurveyFormVersion | null;
  }>(tenantId, async () => {
    const { knex } = await createTenantKnex();
    const db = tenantDb(knex, tenantId);

    const query = db.table<InvitationDetailRow>(SURVEY_INVITATIONS_TABLE)
      .select([
        `${SURVEY_INVITATIONS_TABLE}.invitation_id`,
        `${SURVEY_INVITATIONS_TABLE}.tenant`,
        `${SURVEY_INVITATIONS_TABLE}.template_id`,
        `${SURVEY_INVITATIONS_TABLE}.form_version_id`,
        `${SURVEY_INVITATIONS_TABLE}.ticket_id`,
        `${SURVEY_INVITATIONS_TABLE}.project_id`,
        `${SURVEY_INVITATIONS_TABLE}.client_id`,
        `${SURVEY_INVITATIONS_TABLE}.contact_id`,
        `${SURVEY_INVITATIONS_TABLE}.token_expires_at`,
        `${SURVEY_INVITATIONS_TABLE}.responded`,
        `${SURVEY_INVITATIONS_TABLE}.responded_at`,
        `${SURVEY_INVITATIONS_TABLE}.opened_at`,
        `${SURVEY_TEMPLATES_TABLE}.prompt_text`,
        `${SURVEY_TEMPLATES_TABLE}.comment_prompt`,
        `${SURVEY_TEMPLATES_TABLE}.thank_you_text`,
        `${SURVEY_TEMPLATES_TABLE}.rating_type`,
        `${SURVEY_TEMPLATES_TABLE}.rating_scale`,
        `${SURVEY_TEMPLATES_TABLE}.rating_labels`,
      ]);

    db.tenantJoin(
      query,
      SURVEY_TEMPLATES_TABLE,
      `${SURVEY_TEMPLATES_TABLE}.template_id`,
      `${SURVEY_INVITATIONS_TABLE}.template_id`
    );

    const row = (await query
      .where(`${SURVEY_INVITATIONS_TABLE}.survey_token_hash`, hashedToken)
      .first()) as unknown as InvitationDetailRow | undefined;

    if (!row) {
      return { row: undefined, form: null };
    }

    const form = await resolveInvitationSurveyForm(knex, tenantId, {
      formVersionId: row.form_version_id,
      templateId: row.template_id,
    });

    return { row, form };
  });

  const invitationRow = resolved.row;

  if (!invitationRow) {
    throw new Error('Invalid or expired survey token.');
  }

  const tokenExpiresAt = toDate(invitationRow.token_expires_at);

  if (Number.isNaN(tokenExpiresAt.getTime()) || tokenExpiresAt.getTime() <= Date.now()) {
    try {
      const expiredAt = tokenExpiresAt.toISOString();
      const recipientId = invitationRow.contact_id ?? invitationRow.ticket_id ?? invitationRow.project_id ?? invitationRow.invitation_id;

      await publishWorkflowEvent({
        eventType: 'SURVEY_EXPIRED',
        payload: buildSurveyExpiredPayload({
          surveyId: invitationRow.invitation_id,
          recipientId,
          ticketId: invitationRow.ticket_id ?? undefined,
          projectId: invitationRow.project_id ?? undefined,
          expiredAt,
        }),
        ctx: {
          tenantId,
          occurredAt: expiredAt,
          actor: { actorType: 'SYSTEM' },
          idempotencyKey: `survey_expired:${tenantId}:${invitationRow.invitation_id}`,
        },
      });
    } catch (error) {
      logger.warn('[surveyTokenService] Failed to publish workflow survey expired event', {
        tenantId,
        invitationId: invitationRow.invitation_id,
        error: error instanceof Error ? error.message : String(error),
      });
    }

    throw new Error('Survey token has expired.');
  }

  if (invitationRow.responded) {
    throw new Error('Survey already completed.');
  }

  return {
    tenant: tenantId,
    invitation: mapInvitation(invitationRow, resolved.form),
  };
}

function mapInvitation(
  row: InvitationDetailRow,
  form: SurveyFormVersion | null
): SurveyInvitationDetails {
  const tokenExpiresAt = toDate(row.token_expires_at);
  // The pinned version is the source of truth for what this invitation asked;
  // the template's columns stand in only while no version exists.
  const projected = form
    ? projectSurveyTemplateColumns(form.schema, templateProjection(row))
    : templateProjection(row);

  return {
    invitationId: row.invitation_id,
    tenant: row.tenant,
    templateId: row.template_id,
    form: form
      ? { versionId: form.versionId, versionNumber: form.versionNumber, schema: form.schema }
      : null,
    ...(row.ticket_id ? { ticketId: row.ticket_id } : {}),
    ...(row.project_id ? { projectId: row.project_id } : {}),
    clientId: row.client_id ?? null,
    contactId: row.contact_id ?? null,
    tokenExpiresAt,
    responded: row.responded,
    respondedAt: row.responded_at ? toDate(row.responded_at) : null,
    openedAt: row.opened_at ? toDate(row.opened_at) : null,
    template: {
      promptText: projected.promptText,
      commentPrompt: projected.commentPrompt,
      thankYouText: projected.thankYouText,
      ratingType: projected.ratingType,
      ratingScale: projected.ratingScale,
      ratingLabels: projected.ratingLabels,
    },
  };
}

function toDate(input: Date | string): Date {
  return input instanceof Date ? input : new Date(input);
}
