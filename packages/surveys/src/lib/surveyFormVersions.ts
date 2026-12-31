/**
 * Where a survey's response form is stored, and which version answers it.
 *
 * One version end to end. A template has a draft (`survey_templates.form_schema`)
 * and a published pointer (`published_version_id`); a publish writes a new row
 * in `survey_form_versions` and, in the same transaction, re-projects the
 * template's rating columns from the form. An invitation pins the version that
 * was live when it was sent, so the email's marks, the respond page and the
 * submit validation are all the same form even if the author publishes again
 * in between. An invitation from before the designer carries no pointer and
 * resolves to version 1 — which the migration wrote from the template's own
 * settings.
 *
 * Not a server action and not pure: every function takes the knex handle its
 * caller already holds, so the send path, the public token path and the MSP
 * actions all read one implementation.
 */
import { tenantDb } from '@alga-psa/db';
import type { Knex } from 'knex';
import type { BasicFormSchema } from '@alga-psa/forms';

import {
  buildDefaultSurveyFormSchema,
  projectSurveyTemplateColumns,
  readSurveyFormSchema,
  type SurveyTemplateProjection,
} from './surveyFormSchema';

export const SURVEY_TEMPLATES_TABLE = 'survey_templates';
export const SURVEY_FORM_VERSIONS_TABLE = 'survey_form_versions';

export interface SurveyFormVersion {
  versionId: string;
  versionNumber: number;
  schema: BasicFormSchema;
}

type VersionRow = {
  tenant: string;
  version_id: string;
  template_id: string;
  version_number: number;
  form_schema_snapshot: unknown;
  published_by?: string | null;
  published_at?: Date | string;
};

type TemplateFormRow = {
  template_id: string;
  form_schema: unknown;
  published_version_id: string | null;
  rating_type: string;
  rating_scale: number;
  rating_labels: unknown;
  prompt_text: string;
  comment_prompt: string;
  thank_you_text: string;
};

const TEMPLATE_FORM_COLUMNS = [
  'template_id',
  'form_schema',
  'published_version_id',
  'rating_type',
  'rating_scale',
  'rating_labels',
  'prompt_text',
  'comment_prompt',
  'thank_you_text',
] as const;

function readLabels(raw: unknown): Record<string, string> {
  if (!raw) return {};
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? (parsed as Record<string, string>) : {};
    } catch {
      return {};
    }
  }
  return typeof raw === 'object' ? (raw as Record<string, string>) : {};
}

export function templateProjection(row: {
  rating_type: string;
  rating_scale: number;
  rating_labels: unknown;
  prompt_text: string;
  comment_prompt: string;
  thank_you_text: string;
}): SurveyTemplateProjection {
  return {
    ratingType: row.rating_type,
    ratingScale: Number(row.rating_scale),
    ratingLabels: readLabels(row.rating_labels),
    promptText: row.prompt_text,
    commentPrompt: row.comment_prompt,
    thankYouText: row.thank_you_text,
  };
}

function toVersion(row: VersionRow | undefined): SurveyFormVersion | null {
  if (!row) return null;
  return {
    versionId: row.version_id,
    versionNumber: Number(row.version_number),
    schema: readSurveyFormSchema(
      typeof row.form_schema_snapshot === 'string'
        ? safeParse(row.form_schema_snapshot)
        : row.form_schema_snapshot
    ),
  };
}

function safeParse(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

async function loadTemplateFormRow(
  knex: Knex | Knex.Transaction,
  tenant: string,
  templateId: string
): Promise<TemplateFormRow | undefined> {
  return tenantDb(knex, tenant)
    .table<TemplateFormRow>(SURVEY_TEMPLATES_TABLE)
    .select(...TEMPLATE_FORM_COLUMNS)
    .where({ template_id: templateId })
    .first() as unknown as Promise<TemplateFormRow | undefined>;
}

export async function loadSurveyFormVersionById(
  knex: Knex | Knex.Transaction,
  tenant: string,
  versionId: string
): Promise<SurveyFormVersion | null> {
  const row = await tenantDb(knex, tenant)
    .table<VersionRow>(SURVEY_FORM_VERSIONS_TABLE)
    .select('version_id', 'version_number', 'form_schema_snapshot')
    .where({ version_id: versionId })
    .first();
  return toVersion(row as VersionRow | undefined);
}

async function loadFirstVersion(
  knex: Knex | Knex.Transaction,
  tenant: string,
  templateId: string
): Promise<SurveyFormVersion | null> {
  const row = await tenantDb(knex, tenant)
    .table<VersionRow>(SURVEY_FORM_VERSIONS_TABLE)
    .select('version_id', 'version_number', 'form_schema_snapshot')
    .where({ template_id: templateId })
    .orderBy('version_number', 'asc')
    .first();
  return toVersion(row as VersionRow | undefined);
}

/** The version an invitation is answered against: the one it pinned, else version 1. */
export async function resolveInvitationSurveyForm(
  knex: Knex | Knex.Transaction,
  tenant: string,
  invitation: { formVersionId?: string | null; templateId: string }
): Promise<SurveyFormVersion | null> {
  if (invitation.formVersionId) {
    const pinned = await loadSurveyFormVersionById(knex, tenant, invitation.formVersionId);
    if (pinned) return pinned;
  }
  return loadFirstVersion(knex, tenant, invitation.templateId);
}

/** What a new invitation pins: the template's published version. */
export async function loadPublishedSurveyForm(
  knex: Knex | Knex.Transaction,
  tenant: string,
  templateId: string
): Promise<SurveyFormVersion | null> {
  const row = await loadTemplateFormRow(knex, tenant, templateId);
  if (!row) return null;
  if (row.published_version_id) {
    const published = await loadSurveyFormVersionById(knex, tenant, row.published_version_id);
    if (published) return published;
  }
  return loadFirstVersion(knex, tenant, templateId);
}

export interface SurveyFormEditorState {
  /** The schema the designer opens: the draft, else the published one, else the default. */
  draft: BasicFormSchema;
  published: SurveyFormVersion | null;
}

export async function loadSurveyFormEditorState(
  knex: Knex | Knex.Transaction,
  tenant: string,
  templateId: string
): Promise<SurveyFormEditorState | null> {
  const row = await loadTemplateFormRow(knex, tenant, templateId);
  if (!row) return null;

  const published = row.published_version_id
    ? await loadSurveyFormVersionById(knex, tenant, row.published_version_id)
    : await loadFirstVersion(knex, tenant, templateId);

  const storedDraft = row.form_schema ? readSurveyFormSchema(
    typeof row.form_schema === 'string' ? safeParse(row.form_schema) : row.form_schema
  ) : null;

  const draft =
    storedDraft && storedDraft.fields.length > 0
      ? storedDraft
      : (published?.schema ?? buildDefaultSurveyFormSchema(templateProjection(row)));

  return { draft, published };
}

/** A draft save. The projected columns are not touched: only a publish moves them (A1). */
export async function saveSurveyFormDraft(
  trx: Knex.Transaction,
  tenant: string,
  templateId: string,
  schema: BasicFormSchema
): Promise<void> {
  await tenantDb(trx, tenant)
    .table(SURVEY_TEMPLATES_TABLE)
    .where({ template_id: templateId })
    .update({ form_schema: JSON.stringify(schema), updated_at: trx.fn.now() });
}

export interface PublishSurveyFormResult {
  version: SurveyFormVersion;
  projection: SurveyTemplateProjection;
}

/**
 * Publish: a new version row, the pointer moved, and the template's rating
 * columns re-projected from the form — all in the caller's transaction, so the
 * email, the token service and the analytics never see one without the other.
 */
export async function publishSurveyForm(
  trx: Knex.Transaction,
  tenant: string,
  templateId: string,
  schema: BasicFormSchema,
  publishedBy?: string | null
): Promise<PublishSurveyFormResult> {
  const row = await loadTemplateFormRow(trx, tenant, templateId);
  if (!row) {
    throw new Error('Survey template not found');
  }

  const [{ max: highest } = { max: null }] = (await tenantDb(trx, tenant)
    .table(SURVEY_FORM_VERSIONS_TABLE)
    .where({ template_id: templateId })
    .max<{ max: number | string | null }[]>({ max: 'version_number' })) as unknown as Array<{
    max: number | string | null;
  }>;
  const nextVersionNumber = (Number(highest) || 0) + 1;

  const [versionRow] = await tenantDb(trx, tenant)
    .table<VersionRow>(SURVEY_FORM_VERSIONS_TABLE)
    .insert({
      tenant,
      template_id: templateId,
      version_number: nextVersionNumber,
      form_schema_snapshot: JSON.stringify(schema),
      published_by: publishedBy ?? null,
      published_at: trx.fn.now(),
    })
    .returning(['version_id', 'version_number', 'form_schema_snapshot']);

  if (!versionRow) {
    throw new Error('Survey form version insert completed without returning a record.');
  }

  const projection = projectSurveyTemplateColumns(schema, templateProjection(row));

  await tenantDb(trx, tenant)
    .table(SURVEY_TEMPLATES_TABLE)
    .where({ template_id: templateId })
    .update({
      form_schema: JSON.stringify(schema),
      published_version_id: versionRow.version_id,
      rating_type: projection.ratingType,
      rating_scale: projection.ratingScale,
      rating_labels: JSON.stringify(projection.ratingLabels),
      prompt_text: projection.promptText,
      comment_prompt: projection.commentPrompt,
      thank_you_text: projection.thankYouText,
      updated_at: trx.fn.now(),
    });

  return {
    version: {
      versionId: versionRow.version_id,
      versionNumber: Number(versionRow.version_number ?? nextVersionNumber),
      schema,
    },
    projection,
  };
}
