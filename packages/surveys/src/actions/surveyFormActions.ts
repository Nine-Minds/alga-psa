'use server';

/**
 * The survey side of Form Studio: read the form, save the draft, publish it.
 *
 * A draft save touches nothing but `survey_templates.form_schema` — the rating
 * columns the invitation email and the analytics read only move on a publish
 * (A1), and they move as a projection of the form, in the same transaction as
 * the new version row.
 */
import { createTenantKnex, tenantDb, withTransaction } from '@alga-psa/db';
import { hasPermission, withAuth } from '@alga-psa/auth';
import {
  normalizeBasicFormSchema,
  validateBasicFormSchema,
  type BasicFormField,
  type BasicFormSchema,
  type BasicFormSettings,
} from '@alga-psa/forms';
import {
  actionError,
  permissionError,
  type ActionMessageError,
  type ActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';

import { validateSurveyFormSchema, type SurveyFormIssue } from '../lib/surveyFormSchema';
import {
  loadSurveyFormEditorState,
  publishSurveyForm,
  saveSurveyFormDraft,
  SURVEY_TEMPLATES_TABLE,
} from '../lib/surveyFormVersions';

export type SurveyFormActionError = ActionMessageError | ActionPermissionError;

export interface SurveyFormEditorData {
  templateId: string;
  templateName: string;
  /** The schema the designer opens. */
  schema: BasicFormSchema;
  publishedVersionId: string | null;
  publishedVersionNumber: number | null;
}

type TemplateNameRow = { template_id: string; template_name: string };

const SETTINGS_READ = 'read';
const SETTINGS_UPDATE = 'update';

async function assertSurveySettingsPermission(
  user: Parameters<Parameters<typeof withAuth>[0]>[0],
  action: typeof SETTINGS_READ | typeof SETTINGS_UPDATE,
  knex: Parameters<typeof tenantDb>[0]
): Promise<void> {
  if (!(await hasPermission(user, 'settings', action, knex as never))) {
    throw permissionError('You do not have permission to manage survey forms.');
  }
}

/** The wording for an invariant the author broke, keyed for the UI to translate. */
export function describeSurveyFormIssue(issue: SurveyFormIssue): string {
  switch (issue.code) {
    case 'rating-missing':
      return 'A survey form must contain a rating question.';
    case 'rating-duplicated':
      return 'A survey form can only contain one rating question.';
    case 'rating-optional':
      return 'The rating question is always asked and cannot be optional.';
    case 'rating-conditional':
      return 'The rating question cannot be shown conditionally.';
    default:
      return 'This survey form is not valid.';
  }
}

export const getSurveyFormEditorDataAction = withAuth(
  async (user, { tenant }, templateId: string): Promise<SurveyFormEditorData | null | SurveyFormActionError> => {
    const { knex } = await createTenantKnex();
    await assertSurveySettingsPermission(user, SETTINGS_READ, knex);

    const row = (await tenantDb(knex, tenant)
      .table<TemplateNameRow>(SURVEY_TEMPLATES_TABLE)
      .select('template_id', 'template_name')
      .where({ template_id: templateId })
      .first()) as TemplateNameRow | undefined;

    if (!row) {
      return null;
    }

    const state = await loadSurveyFormEditorState(knex, tenant, templateId);
    if (!state) {
      return null;
    }

    return {
      templateId: row.template_id,
      templateName: row.template_name,
      schema: state.draft,
      publishedVersionId: state.published?.versionId ?? null,
      publishedVersionNumber: state.published?.versionNumber ?? null,
    };
  }
);

function assembleSchema(
  elements: BasicFormField[],
  settings: BasicFormSettings | undefined
): BasicFormSchema {
  return normalizeBasicFormSchema({ fields: elements, settings });
}

/** Every reason this schema cannot be stored, in form order: shape first, then survey rules. */
function collectIssues(schema: BasicFormSchema): string[] {
  const shape = validateBasicFormSchema(schema);
  if (!shape.isValid) {
    return shape.errors;
  }
  // Refused, never repaired: silently dropping a second rating block would
  // throw away an element the author put there.
  return validateSurveyFormSchema(schema).map(describeSurveyFormIssue);
}

export const replaceSurveyFormSchemaAction = withAuth(
  async (
    user,
    { tenant },
    templateId: string,
    elements: BasicFormField[],
    settings?: BasicFormSettings
  ): Promise<{ saved: true } | SurveyFormActionError> => {
    const { knex } = await createTenantKnex();
    await assertSurveySettingsPermission(user, SETTINGS_UPDATE, knex);

    const schema = assembleSchema(elements, settings);
    const issues = collectIssues(schema);
    if (issues.length > 0) {
      return actionError(issues[0]!, 'msp/surveys:errors.form.invalid');
    }

    await withTransaction(knex, async (trx) => {
      await saveSurveyFormDraft(trx, tenant, templateId, schema);
    });

    return { saved: true };
  }
);

export const validateSurveyFormForPublishAction = withAuth(
  async (user, { tenant }, templateId: string): Promise<{ errors: string[] }> => {
    const { knex } = await createTenantKnex();
    await assertSurveySettingsPermission(user, SETTINGS_READ, knex);

    const state = await loadSurveyFormEditorState(knex, tenant, templateId);
    if (!state) {
      return { errors: ['Survey template not found.'] };
    }
    return { errors: collectIssues(state.draft) };
  }
);

export const publishSurveyFormAction = withAuth(
  async (
    user,
    { tenant },
    templateId: string
  ): Promise<{ versionId: string; versionNumber: number } | SurveyFormActionError> => {
    const { knex } = await createTenantKnex();
    await assertSurveySettingsPermission(user, SETTINGS_UPDATE, knex);

    const state = await loadSurveyFormEditorState(knex, tenant, templateId);
    if (!state) {
      return actionError('Survey template not found.', 'msp/surveys:errors.template.notFound');
    }

    const issues = collectIssues(state.draft);
    if (issues.length > 0) {
      return actionError(issues[0]!, 'msp/surveys:errors.form.invalid');
    }

    const published = await withTransaction(knex, async (trx) =>
      publishSurveyForm(trx, tenant, templateId, state.draft, user.user_id)
    );

    return {
      versionId: published.version.versionId,
      versionNumber: published.version.versionNumber,
    };
  }
);
