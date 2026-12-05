/**
 * Every existing survey template becomes a designed form, published as
 * version 1, saying exactly what the template already said:
 *
 *   rating block   label = prompt_text, type / scale / labels as stored, so a
 *                  tenant's custom wording survives verbatim
 *   long text      label = comment_prompt, bound to the response's comment column
 *   successMessage = thank_you_text
 *
 * So nothing a client sees changes on deploy; the author simply gains the
 * ability to add to the form. Invitations that were sent before this migration
 * carry no form_version_id and resolve to version 1, which is this one.
 *
 * The schema is built here as a frozen literal rather than imported from
 * `@alga-psa/surveys`: a migration is an artifact of its moment and must keep
 * producing the same rows after the runtime builder moves on. A unit test
 * compares the two shapes so they cannot drift unnoticed.
 *
 * Citus: the survey tables are tenant-local. Every statement carries the tenant
 * and every value is a literal — never a column reference in SET.
 */

const TEMPLATES = 'survey_templates';
const VERSIONS = 'survey_form_versions';

const RATING_TYPES = ['stars', 'numbers', 'emojis'];
const RATING_SCALES = [3, 5, 10];
const DEFAULT_RATING_LABELS = {
  3: { 1: 'Poor', 2: 'Good', 3: 'Excellent' },
  5: { 1: 'Very Poor', 2: 'Poor', 3: 'Average', 4: 'Good', 5: 'Excellent' },
  10: {
    1: 'Terrible',
    2: 'Very Poor',
    3: 'Poor',
    4: 'Below Average',
    5: 'Average',
    6: 'Above Average',
    7: 'Good',
    8: 'Very Good',
    9: 'Excellent',
    10: 'Perfect',
  },
};

function readLabels(raw) {
  if (!raw) return {};
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
      return {};
    }
  }
  return typeof raw === 'object' ? raw : {};
}

function buildDefaultForm(template) {
  const type = RATING_TYPES.includes(template.rating_type) ? template.rating_type : 'emojis';
  const scale = RATING_SCALES.includes(Number(template.rating_scale))
    ? Number(template.rating_scale)
    : 5;
  const stored = readLabels(template.rating_labels);
  const labels = {};
  for (let score = 1; score <= scale; score += 1) {
    const key = String(score);
    const authored = stored[key];
    labels[key] =
      typeof authored === 'string' && authored.trim().length > 0
        ? authored.trim()
        : (DEFAULT_RATING_LABELS[scale] && DEFAULT_RATING_LABELS[scale][key]) || key;
  }

  return {
    fields: [
      {
        key: 'rating',
        type: 'rating',
        label:
          (template.prompt_text || '').trim() || 'How would you rate your support experience?',
        helpText: null,
        required: true,
        rating: { type, scale, labels },
      },
      {
        key: 'comment',
        type: 'long-text',
        label: (template.comment_prompt || '').trim() || 'Additional comments (optional)',
        helpText: null,
        required: false,
        binding: { surveyResponseColumn: 'comment' },
      },
    ],
    settings: {
      successMessage: (template.thank_you_text || '').trim() || 'Thank you for your feedback!',
    },
  };
}

exports.up = async function up(knex) {
  const templates = await knex(TEMPLATES).select(
    'tenant',
    'template_id',
    'rating_type',
    'rating_scale',
    'rating_labels',
    'prompt_text',
    'comment_prompt',
    'thank_you_text',
    'form_schema',
    'published_version_id'
  );

  // One pass per template: a few rows per tenant, each with its own wording, so
  // there is nothing to batch and nothing to compute from another column.
  for (const template of templates) {
    if (template.published_version_id) continue;

    const schema = buildDefaultForm(template);
    const snapshot = JSON.stringify(schema);

    const existing = await knex(VERSIONS)
      .where({ tenant: template.tenant, template_id: template.template_id, version_number: 1 })
      .first();

    let versionId = existing ? existing.version_id : null;
    if (!versionId) {
      // The lint's chronological audit resolves "existing table" by execution
      // order, so it sees survey_form_versions as already existing here; its
      // PR-diff mode reads the table as new and reports the annotation below as
      // unused (a warning, not a gate). Keep the annotation: the audit is the
      // mode that fails without it.
      // migration-lint: allow 5 - survey_form_versions is created empty by the sibling 20261204130000 that runs immediately before this file, so there are no stored rows to batch around; this writes one version-1 row per survey template, a handful per tenant, each carrying that template's own wording
      const inserted = await knex(VERSIONS)
        .insert({
          tenant: template.tenant,
          template_id: template.template_id,
          version_number: 1,
          form_schema_snapshot: snapshot,
        })
        .returning('version_id');
      versionId = inserted[0].version_id;
    }

    await knex(TEMPLATES)
      .where({ tenant: template.tenant, template_id: template.template_id })
      .update({
        form_schema: template.form_schema ?? snapshot,
        published_version_id: versionId,
      });
  }
};

exports.down = async function down(knex) {
  // The forms this wrote are the templates' own settings restated; the columns
  // they live in go away with the previous migration's down().
};
