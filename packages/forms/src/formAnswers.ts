/**
 * Answers checked against the schema that asked for them, on the server.
 *
 * The service-request portal and the public survey respond page both post
 * answers a browser was supposed to have validated, so the server re-runs the
 * same rules: required-ness and per-field validation (`collectFormFieldIssues`),
 * conditional visibility (`computeVisibleFieldKeys`) and — which the portal
 * path never needed, because its answers arrive as form fields — that a choice
 * really is one of the options offered.
 *
 * Pure: no knex, no server-only import, so a client can run it too.
 */
import {
  getFieldElementKind,
  getFieldType,
  type FieldValidationIssue,
} from '@alga-psa/ui/form-fields';

import { collectFormFieldIssues } from './formValidation';
import {
  collectElementVisibilityRules,
  computeVisibleFieldKeys,
  type VisibilityContext,
} from './formVisibility';
import { normalizeBasicFormSchema, type BasicFormField, type BasicFormSchema } from './formSchema';

export interface FormAnswerValidationInput {
  schema: unknown;
  answers: Record<string, unknown>;
  /** Visibility rules may read these; a public form has no requester. */
  context?: VisibilityContext;
}

/**
 * Why an answer was refused for a reason no single field rule covers: it
 * belongs to no element of this schema, or to one the form's own conditions
 * hid, or it is a choice that was never offered.
 */
export type FormAnswerIssueRule = 'unknown-field' | 'hidden-field' | 'option';

export interface FormAnswerIssue {
  fieldKey: string;
  label: string;
  issue: FieldValidationIssue | { rule: FormAnswerIssueRule };
}

export interface FormAnswerValidationResult {
  issues: FormAnswerIssue[];
  /** The answers worth storing: visible inputs only, coerced to their type's shape. */
  answers: Record<string, unknown>;
  visibleFieldKeys: string[];
  schema: BasicFormSchema;
}

const ANONYMOUS_CONTEXT: VisibilityContext = {
  requesterUserId: null,
  clientId: '',
  contactId: null,
};

/**
 * The keys this schema's own conditions ask for, given the answers so far.
 *
 * `validateFormAnswers` uses it to decide what to check; a caller that folds an
 * answer in from outside `answers` (the survey's bound comment) uses it to ask
 * first, because an answer to a hidden element is a refusal.
 */
export function visibleFieldKeysForAnswers(
  schema: unknown,
  answers: Record<string, unknown>,
  context?: VisibilityContext
): string[] {
  return visibleKeysOf(normalizeBasicFormSchema(schema).fields, answers, context);
}

function visibleKeysOf(
  fields: ReadonlyArray<BasicFormField>,
  answers: Record<string, unknown>,
  context?: VisibilityContext
): string[] {
  return computeVisibleFieldKeys(
    fields,
    collectElementVisibilityRules(fields),
    answers,
    context ?? ANONYMOUS_CONTEXT
  );
}

function optionValues(field: BasicFormField): Set<string> | null {
  if (!getFieldType(field.type)?.supportsOptions) return null;
  return new Set((field.options ?? []).map((option) => option.value));
}

function label(field: BasicFormField): string {
  return field.label?.trim() || field.key;
}

/**
 * Every reason a submission must be refused, plus the answers to keep.
 *
 * An answer to an element the form does not have, or to one its own conditions
 * hid, is a refusal rather than a silent drop: the only honest reading of it is
 * that the page and the published schema disagree.
 */
export function validateFormAnswers(
  input: FormAnswerValidationInput
): FormAnswerValidationResult {
  const schema = normalizeBasicFormSchema(input.schema);
  const fields = schema.fields;
  const byKey = new Map(fields.map((field) => [field.key, field]));

  const coerced: Record<string, unknown> = {};
  const issues: FormAnswerIssue[] = [];

  for (const [key, value] of Object.entries(input.answers)) {
    const field = byKey.get(key);
    if (!field || getFieldElementKind(field.type) === 'display') {
      issues.push({ fieldKey: key, label: key, issue: { rule: 'unknown-field' } });
      continue;
    }
    const definition = getFieldType(field.type);
    coerced[key] = definition ? definition.coerce(value) : value;
  }

  const visibleFieldKeys = visibleKeysOf(fields, coerced, input.context);
  const visible = new Set(visibleFieldKeys);

  for (const key of Object.keys(coerced)) {
    if (!visible.has(key)) {
      const field = byKey.get(key)!;
      issues.push({ fieldKey: key, label: label(field), issue: { rule: 'hidden-field' } });
    }
  }

  for (const field of fields) {
    if (!visible.has(field.key)) continue;
    const allowed = optionValues(field);
    if (!allowed) continue;
    const answer = coerced[field.key];
    const chosen = Array.isArray(answer) ? answer : answer === undefined || answer === null || answer === '' ? [] : [answer];
    for (const choice of chosen) {
      if (!allowed.has(String(choice))) {
        issues.push({ fieldKey: field.key, label: label(field), issue: { rule: 'option' } });
      }
    }
  }

  issues.push(
    ...collectFormFieldIssues({
      fields,
      values: coerced,
      visibleFieldKeys: visible,
    })
  );

  const answers: Record<string, unknown> = {};
  for (const field of fields) {
    if (!visible.has(field.key) || getFieldElementKind(field.type) === 'display') continue;
    if (field.key in coerced) answers[field.key] = coerced[field.key];
  }

  return { issues, answers, visibleFieldKeys, schema };
}
