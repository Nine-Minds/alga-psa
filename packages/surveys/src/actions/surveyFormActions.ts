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
import { getServerTranslation } from '@alga-psa/ui/lib/i18n/serverOnly';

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

/** Where every message this action reports is worded. */
const SURVEY_I18N_NAMESPACE = 'msp/surveys';

const SETTINGS_READ = 'read';
const SETTINGS_UPDATE = 'update';

/** The refusal when the caller may not manage survey forms. */
const PERMISSION_MESSAGE = 'You do not have permission to manage survey forms.';
const PERMISSION_I18N_KEY = `${SURVEY_I18N_NAMESPACE}:errors.form.permission`;

/**
 * The designer is a settings surface, so it asks for `settings`, as every other
 * settings screen does. That is narrower than the module around it — the rest
 * of surveys reaches tenant rows with no check at all, a pre-S20 gap pinned for
 * each export — and the S20 contract will not let a new action join that list,
 * so the check stays and `canDesignSurveyFormAction` below lets the UI ask
 * first rather than offer a button that refuses.
 *
 * The refusal is *returned*, never thrown: `withAuth` localizes a returned
 * payload through its `messageKey`, and Next does not serialize a thrown
 * non-Error object to the browser — a throw reached the author as a generic
 * transport message, in English, whatever their language. Someone who opens the
 * designer from a bookmark or a shared link is exactly who needs to read it.
 */
async function surveySettingsRefusal(
  user: Parameters<Parameters<typeof withAuth>[0]>[0],
  action: typeof SETTINGS_READ | typeof SETTINGS_UPDATE,
  knex: Parameters<typeof tenantDb>[0]
): Promise<ActionPermissionError | null> {
  if (await hasPermission(user, 'settings', action, knex as never)) {
    return null;
  }
  return permissionError(PERMISSION_MESSAGE, PERMISSION_I18N_KEY);
}

/**
 * Whether this user may open the designer at all.
 *
 * Reads no tenant data: it answers a question about the caller, so the template
 * screen can show why the form is out of reach instead of a dead-end button.
 */
export const canDesignSurveyFormAction = withAuth(
  async (user): Promise<boolean> => {
    const { knex } = await createTenantKnex();
    return hasPermission(user, 'settings', SETTINGS_UPDATE, knex as never);
  }
);

export interface SurveyFormIssueMessage {
  message: string;
  i18nKey: string;
  params?: Record<string, string>;
}

/**
 * The wording for an invariant the author broke, keyed so the UI can translate it.
 *
 * Not exported: every export of a `'use server'` module has to be an async
 * function, and a plain one breaks the whole action manifest — so this stays
 * local and the issue list leaves the module through the actions below.
 */
function describeSurveyFormIssue(issue: SurveyFormIssue): SurveyFormIssueMessage {
  switch (issue.code) {
    case 'rating-missing':
      return {
        message: 'A survey form must contain a rating question.',
        i18nKey: 'msp/surveys:errors.form.ratingMissing',
      };
    case 'rating-duplicated':
      return {
        message: 'A survey form can only contain one rating question.',
        i18nKey: 'msp/surveys:errors.form.ratingDuplicated',
      };
    case 'rating-optional':
      return {
        message: 'The rating question is always asked and cannot be optional.',
        i18nKey: 'msp/surveys:errors.form.ratingOptional',
      };
    case 'rating-conditional':
      return {
        message: 'The rating question cannot be shown conditionally.',
        i18nKey: 'msp/surveys:errors.form.ratingConditional',
      };
    case 'unsupported-type':
      return {
        message: `A survey form cannot use a "${issue.type}" question: the response page is public.`,
        i18nKey: 'msp/surveys:errors.form.unsupportedType',
        params: { type: issue.type },
      };
    case 'unsupported-option-source':
      return {
        message:
          "A survey form cannot take its options from your organization's data: the response page is public.",
        i18nKey: 'msp/surveys:errors.form.unsupportedOptionSource',
      };
    default:
      return { message: 'This survey form is not valid.', i18nKey: 'msp/surveys:errors.form.invalid' };
  }
}

export const getSurveyFormEditorDataAction = withAuth(
  async (user, { tenant }, templateId: string): Promise<SurveyFormEditorData | null | SurveyFormActionError> => {
    const { knex } = await createTenantKnex();
    const refusal = await surveySettingsRefusal(user, SETTINGS_READ, knex);
    if (refusal) return refusal;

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

/**
 * Every reason this schema cannot be stored, in form order: the shape first
 * (the same English detail the service-request designer reports), then the
 * survey rules, which are refused rather than repaired — silently dropping a
 * second rating block would throw away an element the author put there.
 */
function collectIssues(schema: BasicFormSchema): SurveyFormIssueMessage[] {
  const shape = validateBasicFormSchema(schema);
  if (!shape.isValid) {
    return shape.errors.map((message) => ({
      message,
      i18nKey: 'msp/surveys:errors.form.invalid',
    }));
  }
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
    const refusal = await surveySettingsRefusal(user, SETTINGS_UPDATE, knex);
    if (refusal) return refusal;

    const schema = assembleSchema(elements, settings);
    const issues = collectIssues(schema);
    if (issues.length > 0) {
      const first = issues[0]!;
      return actionError(first.message, first.i18nKey, first.params);
    }

    await withTransaction(knex, async (trx) => {
      await saveSurveyFormDraft(trx, tenant, templateId, schema);
    });

    return { saved: true };
  }
);

/**
 * The pre-flight wording, in the author's language.
 *
 * `withAuth` localizes a returned `actionError` through its `messageKey`, but a
 * pre-flight list is not a refusal, so it has to translate itself — otherwise
 * the designer shows an English sentence inside a translated screen.
 */
async function localizeIssues(issues: SurveyFormIssueMessage[]): Promise<string[]> {
  if (issues.length === 0) {
    return [];
  }
  try {
    const { t } = await getServerTranslation(undefined, SURVEY_I18N_NAMESPACE);
    return issues.map((issue) => {
      const separator = issue.i18nKey.lastIndexOf(':');
      const key = separator === -1 ? issue.i18nKey : issue.i18nKey.slice(separator + 1);
      const translated = t(key, { defaultValue: issue.message, ...(issue.params ?? {}) });
      return typeof translated === 'string' && translated ? translated : issue.message;
    });
  } catch {
    // A missing locale file must never turn a pre-flight into a crash.
    return issues.map((issue) => issue.message);
  }
}

export const validateSurveyFormForPublishAction = withAuth(
  async (user, { tenant }, templateId: string): Promise<{ errors: string[] }> => {
    const { knex } = await createTenantKnex();
    // A pre-flight has no error channel, so the refusal is reported as the one
    // thing standing between this author and a publish — in their language.
    if (await surveySettingsRefusal(user, SETTINGS_READ, knex)) {
      return {
        errors: await localizeIssues([
          { message: PERMISSION_MESSAGE, i18nKey: PERMISSION_I18N_KEY },
        ]),
      };
    }

    const state = await loadSurveyFormEditorState(knex, tenant, templateId);
    if (!state) {
      return {
        errors: await localizeIssues([
          {
            message: 'Survey template not found.',
            i18nKey: `${SURVEY_I18N_NAMESPACE}:errors.template.notFound`,
          },
        ]),
      };
    }
    return { errors: await localizeIssues(collectIssues(state.draft)) };
  }
);

export const publishSurveyFormAction = withAuth(
  async (
    user,
    { tenant },
    templateId: string
  ): Promise<{ versionId: string; versionNumber: number } | SurveyFormActionError> => {
    const { knex } = await createTenantKnex();
    const refusal = await surveySettingsRefusal(user, SETTINGS_UPDATE, knex);
    if (refusal) return refusal;

    const state = await loadSurveyFormEditorState(knex, tenant, templateId);
    if (!state) {
      return actionError('Survey template not found.', 'msp/surveys:errors.template.notFound');
    }

    const issues = collectIssues(state.draft);
    if (issues.length > 0) {
      const first = issues[0]!;
      return actionError(first.message, first.i18nKey, first.params);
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
