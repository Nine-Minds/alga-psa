"use server";

import { tenantDb, withTransaction } from '@alga-psa/db';
import type { Knex } from 'knex';
import { z } from 'zod';

import { createTenantKnex, runWithTenant } from '@alga-psa/db';
import { withAuth, hasPermission } from '@alga-psa/auth';
import type { IBoard, IPriority, IStatus, IUserWithRoles, DeletionValidationResult } from '@alga-psa/types';
import { getAllBoards } from '@alga-psa/reference-data/actions/boardActions';
import { getTicketStatuses } from '@alga-psa/reference-data/actions/status-actions/statusActions';
import { getAllPriorities } from '@alga-psa/reference-data/actions/priorityActions';
import { deleteEntityWithValidation } from '@alga-psa/core/server';
import {
  actionError,
  actionErrorFromValidationIssue,
  isAuthorizationThrow,
  permissionError,
  type ActionMessageError,
  type ActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import { getServerTranslation } from '@alga-psa/ui/lib/i18n/serverOnly';
import { partialWithoutDefaults } from '@alga-psa/validation/lib/partialWithoutDefaults';
import type { RatingDefaultLabelResolver } from '@alga-psa/forms';
import {
  applySurveyTemplateSettingsToForm,
  buildDefaultSurveyFormSchema,
  projectSurveyTemplateColumns,
  type SurveyTemplateProjection,
} from '../lib/surveyFormSchema';
import {
  loadSurveyFormEditorState,
  publishSurveyForm,
  templateProjection,
} from '../lib/surveyFormVersions';

const SURVEY_TEMPLATE_TABLE = 'survey_templates';
const SURVEY_TRIGGER_TABLE = 'survey_triggers';

export type SurveyActionError = ActionMessageError | ActionPermissionError;

function isSurveyActionError(value: unknown): value is SurveyActionError {
  return Boolean(
    value &&
    typeof value === 'object' &&
    (
      typeof (value as { actionError?: unknown }).actionError === 'string' ||
      typeof (value as { permissionError?: unknown }).permissionError === 'string'
    )
  );
}

function surveyActionErrorFrom(error: unknown): SurveyActionError | null {
  if (isSurveyActionError(error)) {
    return error;
  }

  if (error instanceof z.ZodError) {
    const firstIssue = error.issues[0];
    return firstIssue?.message
      ? actionErrorFromValidationIssue(firstIssue)
      : actionError('Survey data is invalid. Please review the form and try again.', 'msp/surveys:errors.survey.invalidData');
  }

  if (error instanceof Error) {
    const message = error.message;
    if (isAuthorizationThrow(error) || /unauthorized|not authenticated|must sign in/i.test(message)) {
      return permissionError(message);
    }
    if (message === 'Survey template not found') {
      return actionError('Survey template not found. It may have been deleted. Please refresh and try again.', 'msp/surveys:errors.template.notFound');
    }
    if (message === 'Survey trigger not found') {
      return actionError('Survey trigger not found. It may have been deleted. Please refresh and try again.', 'msp/surveys:errors.trigger.notFound');
    }
    if (message === 'Template does not belong to current tenant') {
      return actionError('Choose an existing survey template before saving the trigger.', 'msp/surveys:errors.trigger.templateRequired');
    }
    if (
      message === 'Unable to load boards.' ||
      message === 'Unable to load statuses.' ||
      message === 'Unable to load priorities.'
    ) {
      return actionError(message);
    }
  }

  const dbError = error as { code?: string; column?: string; constraint?: string };
  if (dbError?.code === '22P02') {
    return actionError('One of the selected survey values is invalid. Please refresh and try again.', 'msp/surveys:errors.survey.invalidValue');
  }
  if (dbError?.code === '23502') {
    return dbError.column
      ? actionError(
          `Missing required survey field: ${dbError.column}.`,
          'msp/surveys:errors.survey.missingFieldNamed',
          { field: dbError.column },
        )
      : actionError('Missing required survey field.', 'msp/surveys:errors.survey.missingField');
  }
  if (dbError?.code === '23503') {
    return actionError('The selected survey template or related record no longer exists. Please refresh and try again.', 'msp/surveys:errors.survey.referenceMissing');
  }
  if (dbError?.code === '23505') {
    return actionError('A survey record with these details already exists.', 'msp/surveys:errors.survey.duplicate');
  }
  if (dbError?.code === '23514') {
    return actionError('One of the survey values is not allowed. Please review the form and try again.', 'msp/surveys:errors.survey.notAllowed');
  }

  return null;
}

const ratingTypeSchema = z.enum(['stars', 'numbers', 'emojis']);
const ratingScaleSchema = z.union([z.literal(3), z.literal(5), z.literal(10)]);
const ratingLabelsSchema = z
  .record(z.union([z.string(), z.number()]), z.string().min(1))
  .transform((value) => {
    const entries = Object.entries(value);
    return entries.reduce<Record<string, string>>((acc, [key, label]) => {
      acc[String(key)] = label;
      return acc;
    }, {});
  })
  .optional();

const baseTemplateSchema = z.object({
  templateName: z.string().min(1).max(255),
  ratingType: ratingTypeSchema.default('stars'),
  ratingScale: ratingScaleSchema.default(5),
  ratingLabels: ratingLabelsSchema,
  promptText: z.string().min(1).default('How would you rate your support experience?'),
  commentPrompt: z.string().min(1).default('Additional comments (optional)'),
  thankYouText: z.string().min(1).default('Thank you for your feedback!'),
  isDefault: z.boolean().optional(),
  enabled: z.boolean().optional(),
});

const updateTemplateSchema = partialWithoutDefaults(baseTemplateSchema).extend({
  templateId: z.string().guid().optional(),
});

interface SurveyTemplateDefaults {
  promptText: string;
  commentPrompt: string;
  thankYouText: string;
  ratingDefaultLabel: RatingDefaultLabelResolver;
}

const ENGLISH_TEMPLATE_DEFAULTS = {
  promptText: 'How would you rate your support experience?',
  commentPrompt: 'Additional comments (optional)',
  thankYouText: 'Thank you for your feedback!',
} as const;

/**
 * The wording a template starts from, in the author's language.
 *
 * The question, the comment label, the thank-you line and every score's label
 * are *stored text* that the client later reads, so leaving them to the zod
 * defaults would hand "Very Poor / Poor / Average" to a German MSP's clients.
 * The settings form used to pre-fill them from the locale files; now that the
 * form lives in the designer, the create path resolves them here instead.
 *
 * Outside a request scope (a script, a worker) the translator falls back to the
 * default locale, and a missing key falls back to English — never a throw,
 * because a template must still be creatable.
 */
async function surveyTemplateDefaults(): Promise<SurveyTemplateDefaults> {
  try {
    const { t } = await getServerTranslation(undefined, 'msp/surveys');
    const read = (key: string, fallback: string): string => {
      const value = t(key, { defaultValue: fallback });
      return typeof value === 'string' && value.trim() ? value.trim() : fallback;
    };
    return {
      promptText: read('settings.form.defaults.promptText', ENGLISH_TEMPLATE_DEFAULTS.promptText),
      commentPrompt: read('settings.form.defaults.commentPrompt', ENGLISH_TEMPLATE_DEFAULTS.commentPrompt),
      thankYouText: read('settings.form.defaults.thankYouText', ENGLISH_TEMPLATE_DEFAULTS.thankYouText),
      ratingDefaultLabel: (score, scale) => {
        const value = t(`rating.defaults.${scale}.${score}`, { defaultValue: '' });
        return typeof value === 'string' && value.trim() ? value.trim() : undefined;
      },
    };
  } catch {
    return { ...ENGLISH_TEMPLATE_DEFAULTS, ratingDefaultLabel: () => undefined };
  }
}

const triggerConditionsSchema = z
  .object({
    board_id: z.array(z.string().guid()).optional(),
    status_id: z.array(z.string().guid()).optional(),
    priority: z.array(z.string()).optional(),
  })
  .optional();

const baseTriggerSchema = z.object({
  templateId: z.string().guid(),
  triggerType: z.enum(['ticket_closed', 'project_completed']),
  triggerConditions: triggerConditionsSchema,
  enabled: z.boolean().optional(),
});

const updateTriggerSchema = baseTriggerSchema.partial();

type CreateTemplateInput = z.input<typeof baseTemplateSchema>;
type UpdateTemplateInput = z.input<typeof updateTemplateSchema>;
type CreateTriggerInput = z.input<typeof baseTriggerSchema>;
type UpdateTriggerInput = z.input<typeof updateTriggerSchema>;

type TemplateRow = {
  template_id: string;
  tenant: string;
  template_name: string;
  is_default: boolean;
  rating_type: string;
  rating_scale: number;
  rating_labels: Record<string, string> | string | null;
  prompt_text: string;
  comment_prompt: string;
  thank_you_text: string;
  enabled: boolean;
  created_at: Date | string;
  updated_at: Date | string;
};

type TriggerRow = {
  trigger_id: string;
  tenant: string;
  template_id: string;
  trigger_type: string;
  trigger_conditions: Record<string, unknown> | string | null;
  enabled: boolean;
  created_at: Date | string;
  updated_at: Date | string;
};

export type SurveyTemplate = {
  templateId: string;
  templateName: string;
  isDefault: boolean;
  ratingType: 'stars' | 'numbers' | 'emojis';
  ratingScale: number;
  ratingLabels: Record<string, string>;
  promptText: string;
  commentPrompt: string;
  thankYouText: string;
  enabled: boolean;
  createdAt: Date;
  updatedAt: Date;
};

export type TicketTriggerConditions = {
  board_id?: string[];
  status_id?: string[];
  priority?: string[];
};

export type ProjectTriggerConditions = {
  status_id?: string[];
};

export type SurveyTriggerConditions = TicketTriggerConditions | ProjectTriggerConditions;

export type SurveyTrigger = {
  triggerId: string;
  templateId: string;
  triggerType: 'ticket_closed' | 'project_completed';
  triggerConditions: SurveyTriggerConditions;
  enabled: boolean;
  createdAt: Date;
  updatedAt: Date;
};

export const getSurveyTemplates = withAuth(async (_user, { tenant }): Promise<SurveyTemplate[] | SurveyActionError> => {
  try {
    const { knex } = await createTenantKnex();

    const rows = await tenantDb(knex, tenant).table<TemplateRow>(SURVEY_TEMPLATE_TABLE)
      .orderBy('template_name', 'asc');

    return rows.map(mapTemplateRow);
  } catch (error) {
    const expected = surveyActionErrorFrom(error);
    if (expected) return expected;
    throw error;
  }
});

export const getSurveyTemplateById = withAuth(async (_user, { tenant }, templateId: string): Promise<SurveyTemplate | null | SurveyActionError> => {
  try {
    const { knex } = await createTenantKnex();

    const row = await tenantDb(knex, tenant).table<TemplateRow>(SURVEY_TEMPLATE_TABLE)
      .where({ template_id: templateId })
      .first();

    return row ? mapTemplateRow(row) : null;
  } catch (error) {
    const expected = surveyActionErrorFrom(error);
    if (expected) return expected;
    throw error;
  }
});

export const createSurveyTemplate = withAuth(async (user, { tenant }, input: CreateTemplateInput): Promise<SurveyTemplate | SurveyActionError> => {
  try {
    // Resolved before parsing, so the author's language — not zod's English —
    // is what an omitted prompt stores.
    const defaults = await surveyTemplateDefaults();
    const parsed = baseTemplateSchema.parse({
      ...input,
      promptText: input?.promptText ?? defaults.promptText,
      commentPrompt: input?.commentPrompt ?? defaults.commentPrompt,
      thankYouText: input?.thankYouText ?? defaults.thankYouText,
    });
    const { knex } = await createTenantKnex();

    const inserted = await withTransaction(knex, async (trx) => {
      if (parsed.isDefault) {
        await tenantDb(trx, tenant).table(SURVEY_TEMPLATE_TABLE)
          .update({ is_default: false, updated_at: trx.fn.now() });
      }

      // A new template starts from the same default form every existing one
      // migrated to: the score, then an optional comment.
      const form = buildDefaultSurveyFormSchema(parsed, defaults.ratingDefaultLabel);
      const projection = projectSurveyTemplateColumns(form, {
        ratingType: parsed.ratingType,
        ratingScale: parsed.ratingScale,
        ratingLabels: parsed.ratingLabels ?? {},
        promptText: parsed.promptText,
        commentPrompt: parsed.commentPrompt,
        thankYouText: parsed.thankYouText,
      });

      const payload = buildTemplateInsertPayload(trx, tenant, parsed, projection);
      const [row] = await tenantDb(trx, tenant).table<TemplateRow>(SURVEY_TEMPLATE_TABLE)
        .insert(payload)
        .returning('*');

      if (!row) {
        throw new Error('Survey template insert completed without returning a record.');
      }

      // Published as version 1, so an invitation sent a moment later has a
      // version to pin and the respond page has a form to render.
      await publishSurveyForm(trx, tenant, row.template_id, form, user.user_id);

      const refreshed = await tenantDb(trx, tenant).table<TemplateRow>(SURVEY_TEMPLATE_TABLE)
        .where({ template_id: row.template_id })
        .first();

      return refreshed ?? row;
    });

    return mapTemplateRow(inserted);
  } catch (error) {
    const expected = surveyActionErrorFrom(error);
    if (expected) return expected;
    throw error;
  }
});

export const updateSurveyTemplate = withAuth(async (user, { tenant }, templateId: string, input: UpdateTemplateInput): Promise<SurveyTemplate | SurveyActionError> => {
  try {
    const parsed = updateTemplateSchema.parse(input);
    const { knex } = await createTenantKnex();
    // Moving to another scale starts the score labels over; they are filled in
    // the author's language, as the settings form always did.
    const defaults = templateSettingsTouched(parsed) ? await surveyTemplateDefaults() : null;

    const updated = await withTransaction(knex, async (trx) => {
      const current = await tenantDb(trx, tenant).table<TemplateRow>(SURVEY_TEMPLATE_TABLE)
        .where({ template_id: templateId })
        .first()
        .forUpdate();

      if (!current) {
        throw new Error('Survey template not found');
      }

      if (parsed.isDefault) {
        await tenantDb(trx, tenant).table(SURVEY_TEMPLATE_TABLE)
          .update({ is_default: false, updated_at: trx.fn.now() });
      }

      const updatePayload = buildTemplateUpdatePayload(trx, parsed);
      await tenantDb(trx, tenant).table(SURVEY_TEMPLATE_TABLE)
        .where({ template_id: templateId })
        .update(updatePayload);

      // Rating and prompt inputs change the *form*; publishing it projects them
      // back onto the template's columns, so there is still one source of truth.
      if (defaults) {
        const editorState = await loadSurveyFormEditorState(trx, tenant, templateId);
        const base =
          editorState?.draft ??
          buildDefaultSurveyFormSchema(templateProjection(current), defaults.ratingDefaultLabel);
        await publishSurveyForm(
          trx,
          tenant,
          templateId,
          applySurveyTemplateSettingsToForm(
            base,
            {
              ...(parsed.ratingType ? { ratingType: parsed.ratingType } : {}),
              ...(typeof parsed.ratingScale === 'number' ? { ratingScale: parsed.ratingScale } : {}),
              ...(parsed.ratingLabels ? { ratingLabels: parsed.ratingLabels } : {}),
              ...(typeof parsed.promptText === 'string' ? { promptText: parsed.promptText } : {}),
              ...(typeof parsed.commentPrompt === 'string' ? { commentPrompt: parsed.commentPrompt } : {}),
              ...(typeof parsed.thankYouText === 'string' ? { thankYouText: parsed.thankYouText } : {}),
            },
            defaults.ratingDefaultLabel,
          ),
          user.user_id
        );
      }

      const refreshed = await tenantDb(trx, tenant).table<TemplateRow>(SURVEY_TEMPLATE_TABLE)
        .where({ template_id: templateId })
        .first();

      if (!refreshed) {
        throw new Error('Updated survey template could not be reloaded.');
      }

      return refreshed;
    });

    return mapTemplateRow(updated);
  } catch (error) {
    const expected = surveyActionErrorFrom(error);
    if (expected) return expected;
    throw error;
  }
});

export const deleteSurveyTemplate = withAuth(async (
  _user,
  { tenant },
  templateId: string
): Promise<DeletionValidationResult & { success: boolean; deleted?: boolean }> => {
  try {
    const { knex } = await createTenantKnex();
    const result = await deleteEntityWithValidation('survey_template', templateId, knex, tenant, async (trx, tenantId) => {
      const deleted = await tenantDb(trx, tenantId).table(SURVEY_TEMPLATE_TABLE)
        .where({ template_id: templateId })
        .del();

      if (deleted === 0) {
        throw new Error('Survey template not found');
      }
    });

    return {
      ...result,
      success: result.deleted === true,
      deleted: result.deleted
    };
  } catch (error) {
    console.error('Failed to delete survey template:', error);
    const message = error instanceof Error && error.message === 'Survey template not found'
      ? 'Survey template not found.'
      : 'Failed to delete survey template. Please try again.';
    return {
      success: false,
      canDelete: false,
      code: 'VALIDATION_FAILED',
      message,
      dependencies: [],
      alternatives: []
    };
  }
});

export const getSurveyTriggers = withAuth(async (_user, { tenant }): Promise<SurveyTrigger[] | SurveyActionError> => {
  try {
    const { knex } = await createTenantKnex();

    const rows = await tenantDb(knex, tenant).table<TriggerRow>(SURVEY_TRIGGER_TABLE)
      .orderBy('created_at', 'asc');

    return rows.map(mapTriggerRow);
  } catch (error) {
    const expected = surveyActionErrorFrom(error);
    if (expected) return expected;
    throw error;
  }
});

export async function getSurveyTriggersForTenant(
  tenantId: string,
  connection?: Knex | Knex.Transaction
): Promise<SurveyTrigger[]> {
  return runWithTenant(tenantId, async () => {
    const knex = connection ?? (await createTenantKnex()).knex;
    const rows = await tenantDb(knex, tenantId).table<TriggerRow>(SURVEY_TRIGGER_TABLE)
      .orderBy('created_at', 'asc');

    return rows.map(mapTriggerRow);
  });
}

export const createSurveyTrigger = withAuth(async (_user, { tenant }, input: CreateTriggerInput): Promise<SurveyTrigger | SurveyActionError> => {
  try {
    const parsed = baseTriggerSchema.parse(input);
    const { knex } = await createTenantKnex();
    const sanitisedConditions = sanitiseTriggerConditions(parsed.triggerType, parsed.triggerConditions);

    const row = await withTransaction(knex, async (trx) => {
      await assertTemplateBelongsToTenant(trx, tenant, parsed.templateId);

      const [created] = await tenantDb(trx, tenant).table<TriggerRow>(SURVEY_TRIGGER_TABLE)
        .insert({
          tenant,
          template_id: parsed.templateId,
          trigger_type: parsed.triggerType,
          trigger_conditions: sanitisedConditions,
          enabled: parsed.enabled ?? true,
        })
        .returning('*');

      if (!created) {
        throw new Error('Survey trigger insert completed without returning a record.');
      }

      return created;
    });

    return mapTriggerRow(row);
  } catch (error) {
    const expected = surveyActionErrorFrom(error);
    if (expected) return expected;
    throw error;
  }
});

export const updateSurveyTrigger = withAuth(async (_user, { tenant }, triggerId: string, input: UpdateTriggerInput): Promise<SurveyTrigger | SurveyActionError> => {
  try {
    const parsed = updateTriggerSchema.parse({ ...input, triggerId });
    const { knex } = await createTenantKnex();

    const updated = await withTransaction(knex, async (trx) => {
      const current = await tenantDb(trx, tenant).table<TriggerRow>(SURVEY_TRIGGER_TABLE)
        .where({ trigger_id: triggerId })
        .first()
        .forUpdate();

      if (!current) {
        throw new Error('Survey trigger not found');
      }

      const currentConditions = normaliseTriggerConditions(current.trigger_conditions);

      if (parsed.templateId) {
        await assertTemplateBelongsToTenant(trx, tenant, parsed.templateId);
      }

      const updatePayload: Record<string, unknown> = {
        updated_at: trx.fn.now(),
      };

      const targetTriggerType =
        parsed.triggerType ?? (current.trigger_type as SurveyTrigger['triggerType']);

      if (parsed.templateId) {
        updatePayload.template_id = parsed.templateId;
      }
      if (parsed.triggerType) {
        updatePayload.trigger_type = parsed.triggerType;
      }
      if (parsed.triggerConditions) {
        updatePayload.trigger_conditions = sanitiseTriggerConditions(
          targetTriggerType,
          parsed.triggerConditions
        );
      } else if (parsed.triggerType && parsed.triggerType !== current.trigger_type) {
        updatePayload.trigger_conditions = sanitiseTriggerConditions(
          parsed.triggerType,
          currentConditions
        );
      }
      if (typeof parsed.enabled === 'boolean') {
        updatePayload.enabled = parsed.enabled;
      }

      await tenantDb(trx, tenant).table(SURVEY_TRIGGER_TABLE)
        .where({ trigger_id: triggerId })
        .update(updatePayload);

      const refreshed = await tenantDb(trx, tenant).table<TriggerRow>(SURVEY_TRIGGER_TABLE)
        .where({ trigger_id: triggerId })
        .first();

      if (!refreshed) {
        throw new Error('Updated survey trigger could not be reloaded.');
      }

      return refreshed;
    });

    return mapTriggerRow(updated);
  } catch (error) {
    const expected = surveyActionErrorFrom(error);
    if (expected) return expected;
    throw error;
  }
});

export const deleteSurveyTrigger = withAuth(async (_user, { tenant }, triggerId: string): Promise<void | SurveyActionError> => {
  try {
    const { knex } = await createTenantKnex();

    const deleted = await tenantDb(knex, tenant).table(SURVEY_TRIGGER_TABLE)
      .where({ trigger_id: triggerId })
      .del();

    if (deleted === 0) {
      throw new Error('Survey trigger not found');
    }
  } catch (error) {
    const expected = surveyActionErrorFrom(error);
    if (expected) return expected;
    throw error;
  }
});

function mapTemplateRow(row: TemplateRow): SurveyTemplate {
  return {
    templateId: row.template_id,
    templateName: row.template_name,
    isDefault: row.is_default,
    ratingType: row.rating_type as SurveyTemplate['ratingType'],
    ratingScale: row.rating_scale,
    ratingLabels: normaliseLabels(row.rating_labels),
    promptText: row.prompt_text,
    commentPrompt: row.comment_prompt,
    thankYouText: row.thank_you_text,
    enabled: row.enabled,
    createdAt: toDate(row.created_at),
    updatedAt: toDate(row.updated_at),
  };
}

function mapTriggerRow(row: TriggerRow): SurveyTrigger {
  return {
    triggerId: row.trigger_id,
    templateId: row.template_id,
    triggerType: row.trigger_type as SurveyTrigger['triggerType'],
    triggerConditions: normaliseTriggerConditions(row.trigger_conditions),
    enabled: row.enabled,
    createdAt: toDate(row.created_at),
    updatedAt: toDate(row.updated_at),
  };
}

function normaliseLabels(input: TemplateRow['rating_labels']): Record<string, string> {
  if (!input) {
    return {};
  }

  if (typeof input === 'string') {
    try {
      const parsed = JSON.parse(input);
      return typeof parsed === 'object' && parsed !== null ? normaliseLabels(parsed) : {};
    } catch (_error) {
      return {};
    }
  }

  return Object.entries(input).reduce<Record<string, string>>((acc, [key, value]) => {
    acc[String(key)] = typeof value === 'string' ? value : String(value ?? '');
    return acc;
  }, {});
}

function normaliseTriggerConditions(
  value: TriggerRow['trigger_conditions']
): SurveyTriggerConditions {
  if (!value) {
    return {};
  }

  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value);
      return normaliseTriggerConditions(parsed);
    } catch (_error) {
      return {};
    }
  }

  const conditions: SurveyTriggerConditions = {};

  if (Array.isArray(value.board_id)) {
    (conditions as any).board_id = value.board_id.filter(isNonEmptyString);
  }
  if (Array.isArray(value.status_id)) {
    conditions.status_id = value.status_id.filter(isNonEmptyString);
  }
  if (Array.isArray(value.priority)) {
    (conditions as any).priority = value.priority.filter(isNonEmptyString);
  }

  return conditions;
}

function filterIds(values: unknown): string[] | undefined {
  if (!Array.isArray(values)) {
    return undefined;
  }
  const filtered = values.filter(isNonEmptyString);
  return filtered.length > 0 ? filtered : undefined;
}

function sanitiseTriggerConditions(
  triggerType: SurveyTrigger['triggerType'],
  conditions?: SurveyTriggerConditions | null
): Record<string, unknown> {
  if (!conditions) {
    return {};
  }

  if (triggerType === 'ticket_closed') {
    const boardIds = filterIds((conditions as TicketTriggerConditions).board_id);
    const statusIds = filterIds(conditions.status_id);
    const priorities = filterIds((conditions as TicketTriggerConditions).priority);

    return {
      ...(boardIds ? { board_id: boardIds } : {}),
      ...(statusIds ? { status_id: statusIds } : {}),
      ...(priorities ? { priority: priorities } : {}),
    };
  }

  if (triggerType === 'project_completed') {
    const statusIds = filterIds(conditions.status_id);
    return statusIds ? { status_id: statusIds } : {};
  }

  return {};
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function toDate(input: Date | string): Date {
  return input instanceof Date ? input : new Date(input);
}

export interface SurveyTriggerReferenceData {
  boards: IBoard[];
  ticketStatuses: IStatus[];
  projectStatuses: IStatus[];
  priorities: IPriority[];
}

const getProjectStatusesForSurveys = withAuth(async (user, { tenant }): Promise<IStatus[]> => {
  const { knex } = await createTenantKnex();

  return withTransaction(knex, async (trx: Knex.Transaction) => {
    // Keep permission consistent with projects; surveys UI should only expose options a user can use.
    // If this becomes too restrictive, we can loosen it with a dedicated permission later.
    if (!(await hasPermission(user, 'project', 'read', trx))) {
      return [];
    }

    return (await tenantDb(trx, tenant).table('statuses')
      .where({ status_type: 'project' })
      .orderBy('order_number', 'asc')
      .orderBy('name', 'asc')) as unknown as IStatus[];
  });
});

export async function getSurveyTriggerReferenceData(): Promise<SurveyTriggerReferenceData | SurveyActionError> {
  try {
    const [boards, ticketStatuses, projectStatuses, priorities] = await Promise.all([
      getAllBoards(true)
        .then((result) => {
          if (isSurveyActionError(result)) throw result;
          return result;
        })
        .catch((error: unknown) => {
          const expected = surveyActionErrorFrom(error);
          if (expected) throw expected;
          console.error('[surveyActions] Failed to load boards for trigger reference data', error);
          throw actionError('Unable to load boards.', 'msp/surveys:errors.options.boardsFailed');
        }),
      getTicketStatuses()
        .then((result) => {
          if (isSurveyActionError(result)) throw result;
          return result;
        })
        .catch((error: unknown) => {
          const expected = surveyActionErrorFrom(error);
          if (expected) throw expected;
          console.error('[surveyActions] Failed to load statuses for trigger reference data', error);
          throw actionError('Unable to load statuses.', 'msp/surveys:errors.options.statusesFailed');
        }),
      getProjectStatusesForSurveys().catch((error: unknown) => {
        console.error('[surveyActions] Failed to load project statuses for trigger reference data', error);
        return [];
      }),
      getAllPriorities('ticket')
        .then((result) => {
          if (isSurveyActionError(result)) throw result;
          return result;
        })
        .catch((error: unknown) => {
          const expected = surveyActionErrorFrom(error);
          if (expected) throw expected;
          console.error('[surveyActions] Failed to load priorities for trigger reference data', error);
          throw actionError('Unable to load priorities.', 'msp/surveys:errors.options.prioritiesFailed');
        }),
    ]);

    return {
      boards,
      ticketStatuses,
      projectStatuses,
      priorities,
    };
  } catch (error) {
    const expected = surveyActionErrorFrom(error);
    if (expected) return expected;
    console.error('[surveyActions] Failed to load trigger reference data', error);
    return actionError('Unable to load survey trigger options. Please try again.', 'msp/surveys:errors.options.triggerOptionsFailed');
  }
}

/**
 * The row a new template starts as. Every rating column here is the *projection*
 * of the default form built from the same inputs — the form is canonical, and
 * these columns are what the invitation email and the analytics read (A2).
 */
function buildTemplateInsertPayload(
  trx: Knex | Knex.Transaction,
  tenantId: string,
  data: z.output<typeof baseTemplateSchema>,
  projection: SurveyTemplateProjection
): Record<string, unknown> {
  return {
    tenant: tenantId,
    template_name: data.templateName,
    is_default: data.isDefault ?? false,
    rating_type: projection.ratingType,
    rating_scale: projection.ratingScale,
    rating_labels: JSON.stringify(projection.ratingLabels),
    prompt_text: projection.promptText,
    comment_prompt: projection.commentPrompt,
    thank_you_text: projection.thankYouText,
    enabled: data.enabled ?? true,
    created_at: trx.fn.now(),
    updated_at: trx.fn.now(),
  };
}

/** Whether an update carries anything the form owns. */
function templateSettingsTouched(data: z.output<typeof updateTemplateSchema>): boolean {
  return (
    data.ratingType !== undefined ||
    data.ratingScale !== undefined ||
    data.ratingLabels !== undefined ||
    data.promptText !== undefined ||
    data.commentPrompt !== undefined ||
    data.thankYouText !== undefined
  );
}

function buildTemplateUpdatePayload(
  trx: Knex | Knex.Transaction,
  data: z.output<typeof updateTemplateSchema>
): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    updated_at: trx.fn.now(),
  };

  if (typeof data.templateName === 'string') {
    payload.template_name = data.templateName;
  }
  if (typeof data.isDefault === 'boolean') {
    payload.is_default = data.isDefault;
  }
  // rating_type / rating_scale / rating_labels / prompt_text / comment_prompt /
  // thank_you_text are deliberately absent: they are projections of the form,
  // rewritten by the publish below (A2).
  if (typeof data.enabled === 'boolean') {
    payload.enabled = data.enabled;
  }

  return payload;
}

async function assertTemplateBelongsToTenant(
  knex: Knex | Knex.Transaction,
  tenantId: string,
  templateId: string
): Promise<void> {
  const exists = await tenantDb(knex, tenantId).table<TemplateRow>(SURVEY_TEMPLATE_TABLE)
    .where({ template_id: templateId })
    .first();

  if (!exists) {
    throw new Error('Template does not belong to current tenant');
  }
}
