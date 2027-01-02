import { evaluateClause } from '@alga-psa/predicates';
/**
 * Shared evaluator for a webhook's `event_filter`.
 *
 * Every fan-out point (ticket, project and the registry-driven entity
 * subscribers) and the API-layer copy in WebhookService evaluate the same
 * rules here, so what the REST API accepts is exactly what delivery honours.
 *
 * A filter is an AND of four independent checks, in this order:
 *   1. `entity_types` - the event's entity ("ticket", "project", "client", ...).
 *   2. `entity_ids`   - any candidate id for the event (the entity's own id and,
 *                       where the registry declares one, its parent id).
 *   3. `conditions`   - every condition must hold (see `evaluateCondition`).
 *   4. `tags`         - the entity carries at least one of the listed tags.
 *
 * Conditions are evaluated against the FULL delivered `data` payload, before
 * the per-subscriber `payload_fields` allowlist projection, so narrowing the
 * delivered payload never widens the filter.
 *
 * Deliberate semantics (documented in the OpenAPI description and the API docs):
 *   - A missing / undefined field fails the condition, including for the
 *     `not_*` operators. A filter never delivers on data the event did not carry.
 *   - Comparisons never coerce types; a type mismatch fails rather than guesses.
 */
import {
  ALWAYS_INCLUDED_KEYS_BY_ENTITY,
  WEBHOOK_COMMERCIAL_PAYLOAD_FIELDS,
  WEBHOOK_PAYLOAD_FIELDS_BY_ENTITY,
} from './payloadFields';

export const EVENT_FILTER_OPERATORS = [
  'equals',
  'not_equals',
  'contains',
  'not_contains',
  'greater_than',
  'less_than',
  'in',
  'not_in',
] as const;

export type EventFilterOperator = (typeof EVENT_FILTER_OPERATORS)[number];

/**
 * Single source of the user-facing semantics, shared by the zod schema
 * (`.describe`) and the OpenAPI spec so the docs cannot drift from the code.
 */
export const EVENT_FILTER_DESCRIPTIONS = {
  filter:
    'Narrows which events reach this webhook. entity_types, entity_ids, conditions and tags are AND-ed; an '
    + 'absent or empty part is not a restriction. Filters are evaluated against the full event payload, before '
    + 'the per-subscriber payload_fields allowlist, so narrowing the delivered payload never widens the filter.',
  entityTypes:
    'Deliver only for these payload entities (ticket, project, client, contact, client_location, quote, asset, checkout). An '
    + 'entity that none of the subscribed event_types produces is rejected with 400, since such a filter could '
    + 'never match.',
  entityIds:
    'Deliver only when the event names one of these ids: the record itself or, where the event declares one, '
    + 'its parent (a contact, client location, quote, asset or checkout event also matches its client_id).',
  conditions:
    'Conditions on the delivered payload; every entry must hold (AND). `field` is a dot-path into `data`: the '
    + 'first segment is a payload field of a subscribed entity (unknown fields are rejected with 400) and later '
    + 'segments reach nested groups such as `comment.is_internal` or `changes.status_id.new`. A field the event '
    + 'did not carry fails the condition, including for not_equals / not_contains / not_in, so nothing is '
    + 'delivered on data that is absent. Comparisons never coerce types: equals/not_equals are strict scalar '
    + 'comparisons, contains/not_contains are case-insensitive substring matches on strings and element matches '
    + 'on arrays (any other field type fails both forms), greater_than/less_than compare number-with-number or '
    + 'string-with-string (lexicographic, so ISO-8601 timestamps order correctly) and fail on mixed types, '
    + 'in/not_in test membership of the supplied array by strict equality. A value whose type the operator '
    + 'cannot use is rejected with 400. The opt-in payload sections `comments`, `phases`, `task_counts`, and '
    + 'opt-in commercial fields (`purchase_cost`, `purchase_cost_currency`, `purchase_date`, `order_number`, '
    + '`vendor_id`) are hydrated after filtering and cannot be used as condition fields. On a webhook subscribed to several '
    + 'entities a condition therefore also blocks the entities whose payload has no such field.',
  conditionField:
    'Dot-path into the event `data` payload. The first segment must be a payload field of a subscribed entity.',
  conditionOperator: 'Comparison to apply. See the conditions description for exact per-operator semantics.',
  conditionValue:
    'Right-hand side, required for every operator. in/not_in need a non-empty array of scalars; '
    + 'greater_than/less_than a number or string; contains/not_contains a string or number; equals/not_equals a '
    + 'string, number, boolean or null.',
  tags:
    'Deliver only when the entity carries at least one of these tags (any-of, compared case-insensitively). '
    + 'Only ticket, project, client and contact records are taggable; a tags filter on a webhook that subscribes '
    + 'to nothing taggable is rejected with 400, and an entity with no tags never matches. A deletion event '
    + 'never matches a tags filter, because the record\'s tags are already gone when it is delivered.',
} as const;

export interface EventFilterCondition {
  field: string;
  operator: EventFilterOperator;
  value?: unknown;
}

export interface WebhookEventFilter {
  entity_types?: readonly string[];
  entity_ids?: readonly string[];
  conditions?: readonly EventFilterCondition[];
  tags?: readonly string[];
  /** Internal bindings keyed by JSON [tagged type, case-folded configured name]. */
  tag_bindings?: Record<string, string[]>;
}

type Scalar = string | number | boolean | null;

function isScalar(value: unknown): value is Scalar {
  return value === null || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean';
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

/**
 * Resolve a dot-path against the delivered payload. The first segment is a
 * payload key; later segments reach into nested groups (`comment.is_internal`,
 * `changes.status_id.new`). Arrays are values, never traversed, so an index
 * segment resolves to undefined.
 */
export function resolveFieldPath(payload: unknown, field: string): unknown {
  if (!field) return undefined;
  let current: unknown = payload;
  for (const segment of field.split('.')) {
    if (current === null || typeof current !== 'object' || Array.isArray(current)) return undefined;
    current = (current as Record<string, unknown>)[segment];
    if (current === undefined) return undefined;
  }
  return current;
}

/** -1 / 0 / 1 for comparable same-type operands, null when the pair is not ordered. */
function compareOrdered(target: unknown, value: unknown): number | null {
  if (isFiniteNumber(target) && isFiniteNumber(value)) {
    return target < value ? -1 : target > value ? 1 : 0;
  }
  // Lexicographic, which is also chronological for ISO-8601 timestamps.
  if (typeof target === 'string' && typeof value === 'string') {
    return target < value ? -1 : target > value ? 1 : 0;
  }
  return null;
}

/** true / false, or null when the operand types make containment meaningless. */
function evaluateContains(target: unknown, value: unknown): boolean | null {
  if (typeof target === 'string') {
    const needle = typeof value === 'string' ? value : isFiniteNumber(value) ? String(value) : null;
    if (needle === null) return null;
    return target.toLowerCase().includes(needle.toLowerCase());
  }
  if (Array.isArray(target)) {
    if (!isScalar(value)) return null;
    return target.some(
      (element) =>
        element === value
        || (typeof element === 'string' && typeof value === 'string'
          && element.toLowerCase() === value.toLowerCase()),
    );
  }
  return null;
}

/**
 * Evaluate one condition against the delivered payload.
 *
 *   equals / not_equals       strict scalar comparison; no coercion ("5" never equals 5).
 *   contains / not_contains   case-insensitive substring on strings, element match on arrays.
 *                             Any other field type fails both forms.
 *   greater_than / less_than  number-vs-number or string-vs-string; mixed types fail.
 *   in / not_in               membership in the supplied array by strict equality.
 */
export function evaluateCondition(condition: EventFilterCondition, payload: unknown): boolean {
  const target = resolveFieldPath(payload, condition.field);
  if (target === undefined) return false;

  const { operator, value } = condition;

  switch (operator) {
    case 'equals':
      return isScalar(target) && isScalar(value) && target === value;
    case 'not_equals':
      return isScalar(target) && isScalar(value) && target !== value;
    case 'contains':
      return evaluateContains(target, value) === true;
    case 'not_contains':
      return evaluateContains(target, value) === false;
    case 'greater_than': {
      const comparison = compareOrdered(target, value);
      return comparison !== null && comparison > 0;
    }
    case 'less_than': {
      const comparison = compareOrdered(target, value);
      return comparison !== null && comparison < 0;
    }
    case 'in':
      return Array.isArray(value) && isScalar(target) && value.some((entry) => entry === target);
    case 'not_in':
      return Array.isArray(value) && value.length > 0 && isScalar(target)
        && !value.some((entry) => entry === target);
    default:
      return false;
  }
}

/**
 * `entity_ids` matches when it is absent/empty, or when any entry equals one of
 * the event's candidate ids (the entity's own id first, then any parent id).
 */
export function matchesEntityIds(
  entityIds: unknown,
  candidateIds: readonly (string | undefined)[],
): boolean {
  if (!Array.isArray(entityIds) || entityIds.length === 0) return true;
  return candidateIds.some((id) => typeof id === 'string' && entityIds.includes(id));
}

export interface EventFilterMatchContext {
  /** Payload-allowlist entity for the public event ("ticket", "client", ...). */
  entityType: string;
  /** Ids an `entity_ids` entry may match for this event. */
  candidateIds: readonly (string | undefined)[];
  /** The full delivered `data` payload, before the per-subscriber allowlist. */
  payload: unknown;
  /**
   * Resolves the entity's tag texts. Only invoked when the filter carries
   * `tags` and every other check already passed, so webhooks without a tag
   * filter never pay for the lookup.
   */
  taggedType?: string;
  getTagIds?: () => Promise<readonly string[]> | readonly string[];
  getTags?: () => Promise<readonly string[]> | readonly string[];
}

export async function matchesEventFilter(
  filter: WebhookEventFilter | Record<string, unknown> | null | undefined,
  context: EventFilterMatchContext,
): Promise<boolean> {
  const eventFilter = filter as WebhookEventFilter | null | undefined;
  if (!eventFilter) return true;

  const entityTypes = eventFilter.entity_types;
  if (Array.isArray(entityTypes) && entityTypes.length > 0 && !entityTypes.includes(context.entityType)) {
    return false;
  }

  if (!matchesEntityIds(eventFilter.entity_ids, context.candidateIds)) {
    return false;
  }

  const conditions = eventFilter.conditions;
  if (Array.isArray(conditions)) {
    for (const condition of conditions) {
      if (!condition || typeof condition !== 'object' || typeof condition.field !== 'string') {
        return false;
      }
      if (!evaluateCondition(condition, context.payload)) {
        return false;
      }
    }
  }

  const wantedTags = Array.isArray(eventFilter.tags)
    ? eventFilter.tags.filter((tag): tag is string => typeof tag === 'string' && tag.length > 0)
    : [];
  if (wantedTags.length > 0) {
    if (eventFilter.tag_bindings) {
      const type = context.taggedType ?? context.entityType;
      const ids = wantedTags.flatMap((tag) => eventFilter.tag_bindings?.[JSON.stringify([type, tag.toLowerCase()])] ?? []);
      if (ids.length > 0 && evaluateClause(
        { path: 'tags', operator: 'in', value: ids },
        { tags: (await context.getTagIds?.()) ?? [] },
      )) return true;
    }
    // Names remain live so definitions added after configuration can match too.
    return evaluateClause(
      { path: 'tags', operator: 'in', value: wantedTags.map((tag) => tag.toLowerCase()) },
      { tags: ((await context.getTags?.()) ?? []).filter((tag) => typeof tag === 'string').map((tag) => tag.toLowerCase()) },
    );
  }

  return true;
}

/**
 * Opt-in payload sections hydrated per subscriber only after the filter has
 * passed (the comment thread, project phases, task roll-ups). They are absent
 * while conditions run, so a condition on them could never match and is
 * rejected instead of silently swallowing every event.
 */
export const NON_FILTERABLE_PAYLOAD_FIELDS: readonly string[] = [
  'comments',
  'phases',
  'task_counts',
  ...WEBHOOK_COMMERCIAL_PAYLOAD_FIELDS,
];

/**
 * Top-level payload keys a `conditions[].field` may start with for the given
 * entities: the selectable fields plus the always-included correlation keys,
 * minus the sections that are not yet hydrated when filters run.
 * Used to reject unevaluable fields at create/update time.
 */
export function conditionFieldRootsForEntities(entities: Iterable<string>): Set<string> {
  const roots = new Set<string>();
  for (const entity of entities) {
    const selectable = (WEBHOOK_PAYLOAD_FIELDS_BY_ENTITY as Record<string, readonly string[]>)[entity];
    for (const field of selectable ?? []) roots.add(field);
    const required = (ALWAYS_INCLUDED_KEYS_BY_ENTITY as Record<string, readonly string[]>)[entity];
    for (const key of required ?? []) roots.add(key);
  }
  for (const field of NON_FILTERABLE_PAYLOAD_FIELDS) roots.delete(field);
  return roots;
}
