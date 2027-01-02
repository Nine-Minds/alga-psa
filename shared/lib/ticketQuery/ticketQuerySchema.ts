/**
 * The ticket list's query schema: every path a ticket-list predicate may name, and how each one
 * compiles. The ticket list filter bar, saved views, URLs and the legacy-filter codec all go through
 * this one declaration; there is no other place that decides what "filter by X" means in SQL.
 *
 * ADDING A TICKET-LIST DIMENSION (recipe; mirrored in packages/predicates/README.md)
 *  1. Declare the attribute or relation below. If it is not a plain column, relation or tag set,
 *     add a named computed-attribute resolver in COMPUTED_RESOLVERS and list it in
 *     TICKET_COMPUTED_ATTRIBUTES.
 *  2. If it introduces a new operator, path kind or value type, update
 *     packages/predicates/spec/SEMANTICS.md and add conformance rows first; all backends must pass.
 *  3. Add rows to the table-driven ticket filter matrix
 *     (server/src/test/integration/ticketListFilterMatrix.integration.test.ts) with explicit expected
 *     ids and totals, including the bundled view and a client-portal user.
 *  4. Add an entry to the filter descriptor table for the toolbar and active-filter chip.
 *  5. The new path name is a persisted contract from its first release: stored views and URLs keep
 *     it. Renames go through the alias map in the view migration hook.
 *
 * RAW SQL is allowed in the computed resolvers below and nowhere else in this file. Each resolver is
 * enumerated in TICKET_COMPUTED_ATTRIBUTES, correlates every table it touches on `tenant`, returns a
 * two-valued boolean for the positive form of its operators, and has its own tests
 * (ticketQuerySchema.test.ts).
 *
 * "Self or any child": clauses that cross a relation hop (`client.*`, `contact.*`) or read a set
 * (`tags`) match a bundle master through any of its children when the list is in bundled view. Own
 * columns and computed attributes (board, status, category, assignee, due date, SLA, ...) always
 * describe the row itself.
 */
import { tagSet } from '@alga-psa/predicates/sql';
import type { Attribute, ComputedAttribute, PredicateLiteral, PredicateOperator, PredicateValue, QuerySchema, SqlFragment } from '@alga-psa/predicates';
import { ticketSlaAtRiskSql, ticketSlaBreachedSql } from './ticketSlaSql';

type Resolver = (alias: string, value: PredicateValue | undefined, nowIso: string, operator: PredicateOperator, tenant: string | undefined) => SqlFragment;

const scalar = (value: PredicateValue | undefined): PredicateLiteral => {
  const result = Array.isArray(value) ? value[0] : value;
  if (result === undefined) throw new Error('Computed ticket predicate requires a scalar value');
  return result;
};
const list = (value: PredicateValue | undefined): PredicateLiteral[] => (Array.isArray(value) ? value : value === undefined ? [] : [value]);

const COMPUTED_RESOLVERS = (() => {
  // Computed attributes return positive, two-valued predicates; the compiler supplies complements.
  // LEVERAGE: friction computed-scalar-comparisons — computed expressions repeat the compiler's scalar operators; an expression resolver would let the compiler own those comparisons.
  const compare = (expression: SqlFragment, type: 'string' | 'uuid', operator: PredicateOperator, value: PredicateValue | undefined): SqlFragment => {
    const repeat = () => [...expression.bindings, ...expression.bindings];
    if (operator === 'is_not_empty') return type === 'string'
      ? { sql: `(${expression.sql}) IS NOT NULL AND (${expression.sql}) <> ''`, bindings: repeat() }
      : { sql: `(${expression.sql}) IS NOT NULL`, bindings: expression.bindings };
    if ((operator === 'equals' || operator === 'not_equals') && scalar(value) === null) {
      const present = compare(expression, type, 'is_not_empty', undefined);
      return operator === 'equals' ? { sql: `NOT (${present.sql})`, bindings: present.bindings } : present;
    }
    if (operator === 'in') {
      const values = list(value);
      return values.length ? { sql: `COALESCE((${expression.sql}) IN (${values.map(() => '?').join(', ')}), FALSE)`, bindings: [...expression.bindings, ...values] } : { sql: 'FALSE', bindings: [] };
    }
    if (operator === 'equals' || operator === 'not_equals') return {
      sql: `COALESCE((${expression.sql}) ${operator === 'equals' ? '=' : '<>'} ?, FALSE)`, bindings: [...expression.bindings, scalar(value)],
    };
    if (operator === 'contains' || operator === 'starts_with' || operator === 'ends_with') {
      const escaped = String(scalar(value)).replace(/[\\%_]/g, (character) => `\\${character}`);
      const pattern = operator === 'contains' ? `%${escaped}%` : operator === 'starts_with' ? `${escaped}%` : `%${escaped}`;
      return { sql: `COALESCE((${expression.sql}) LIKE ? ESCAPE '\\', FALSE)`, bindings: [...expression.bindings, pattern] };
    }
    throw new Error(`Unsupported computed operator ${operator}`);
  };
  return {
  title_folded: (alias, value, _now, operator) => compare({ sql: 'alga_predicate_lower_v1(??)', bindings: [`${alias}.title`] }, 'string', operator, value),
  description_folded: (alias, value, _now, operator) => compare({
    sql: `alga_predicate_lower_v1(alga_checklist_description_v1(??))`,
    bindings: [`${alias}.attributes`],
  }, 'string', operator, value),
  // The ticket list binds this predicate to the current reader's authorized entry query.
  time_entry_report_window: () => ({ sql: 'FALSE', bindings: [] }),
  email_processed_window: (alias, value, _now, _operator, tenant) => {
    const [from, to, provider, sample] = list(value);
    if (typeof from !== 'string' || !Number.isFinite(Date.parse(from)) ||
      (to !== '' && (typeof to !== 'string' || !Number.isFinite(Date.parse(to)))) ||
      (provider !== '' && (typeof provider !== 'string' || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(provider)))) {
      return { sql: 'FALSE', bindings: [] };
    }
    const message = tenantScope('__epm', alias, tenant);
    return {
      sql: `EXISTS (SELECT 1 FROM email_processed_messages AS __epm
        WHERE ${message.sql} AND __epm.ticket_id = ?? AND __epm.processed_at >= ?::timestamptz
        ${to ? 'AND __epm.processed_at < ?::timestamptz' : ''}
        ${provider ? 'AND __epm.provider_id = ?::uuid' : ''}
        ${sample === 'ticket_creation' ? `AND __epm.received_at IS NOT NULL AND ${alias}.entered_at IS NOT NULL` : ''})`,
      bindings: [...message.bindings, `${alias}.ticket_id`, from, ...(to ? [to] : []), ...(provider ? [provider] : [])],
    };
  },
  team_activity_window: (alias, value, now, _operator, tenant): SqlFragment => {
    const [from, to] = list(value);
    if (typeof from !== 'string' || !Number.isFinite(Date.parse(from)) ||
      (to !== '' && (typeof to !== 'string' || !Number.isFinite(Date.parse(to))))) {
      return { sql: 'FALSE', bindings: [] };
    }
    const open = COMPUTED_RESOLVERS.status_closed(alias, false, now, 'equals', tenant);
    const inWindow = (column: string) => ({
      sql: `COALESCE(?? >= ?::timestamptz ${to ? 'AND ?? < ?::timestamptz' : ''}, FALSE)`,
      bindings: [column, from, ...(to ? [column, to] : [])],
    });
    const entered = inWindow(`${alias}.entered_at`);
    const closed = inWindow(`${alias}.closed_at`);
    return {
      sql: `(${entered.sql} OR ${closed.sql} OR ${open.sql})`,
      bindings: [...entered.bindings, ...closed.bindings, ...open.bindings],
    };
  },
  sla_target_sample: (alias, value, _now, _operator, tenant) => {
    const metric = scalar(value);
    if (metric !== 'response' && metric !== 'resolution') return { sql: 'FALSE', bindings: [] };
    const target = tenantScope('__spt', alias, tenant);
    return {
      sql: `EXISTS (SELECT 1 FROM sla_policy_targets AS __spt
        WHERE ${target.sql} AND __spt.sla_policy_id = ?? AND __spt.priority_id = ?? AND ?? IS NOT NULL)`,
      bindings: [...target.bindings, `${alias}.sla_policy_id`, `${alias}.priority_id`, `__spt.${metric}_time_minutes`],
    };
  },
  from_service_request: (alias, value, _now, _operator, tenant) => {
    if (value === null) return { sql: 'FALSE', bindings: [] };
    const sr = tenantScope('__sr', alias, tenant);
    return {
      sql: `EXISTS (SELECT 1 FROM service_request_submissions AS __sr WHERE ${sr.sql} AND __sr.created_ticket_id = ??) = ?`,
      bindings: [...sr.bindings, `${alias}.ticket_id`, scalar(value)],
    };
  },
  service_request_definition_id: (alias, value, _now, operator, tenant) => {
    const sr = tenantScope('__sr', alias, tenant);
    return compare({
      sql: `(SELECT __sr.definition_id FROM service_request_submissions AS __sr WHERE ${sr.sql} AND __sr.created_ticket_id = ?? LIMIT 1)`,
      bindings: [...sr.bindings, `${alias}.ticket_id`],
    }, 'uuid', operator, value);
  },

  /** `board_inactive equals true|false`: the ticket's board is (not) marked inactive. No board: false. */
  board_inactive: (alias, value, _now, _operator, tenant) => {
    const cb = tenantScope('__cb', alias, tenant);
    return {
      sql: `EXISTS (SELECT 1 FROM boards AS __cb WHERE ${cb.sql}
      AND __cb.board_id = ?? AND __cb.is_inactive = ?)`,
      bindings: [...cb.bindings, `${alias}.board_id`, scalar(value) === true],
    };
  },

  /** `status_closed equals true|false`: the ticket's status is (not) a closed status. */
  status_closed: (alias, value, _now, _operator, tenant) => {
    const cs = tenantScope('__cs', alias, tenant);
    return {
      sql: `EXISTS (SELECT 1 FROM statuses AS __cs WHERE ${cs.sql}
      AND __cs.status_id = ?? AND __cs.is_closed = ?)`,
      bindings: [...cs.bindings, `${alias}.status_id`, scalar(value) === true],
    };
  },

  /** `status_name equals <name>`: the ticket's status has this exact name (statuses are per board). */
  status_name: (alias, value, _now, _operator, tenant) => {
    const sn = tenantScope('__sn', alias, tenant);
    return {
      sql: `EXISTS (SELECT 1 FROM statuses AS __sn WHERE ${sn.sql}
      AND __sn.status_id = ?? AND __sn.name = ?)`,
      bindings: [...sn.bindings, `${alias}.status_id`, scalar(value)],
    };
  },

  /**
   * `category in [ids]`: the ticket's category OR subcategory is one of the ids. Selecting a parent
   * matches its subcategorized tickets; selecting a subcategory matches via subcategory_id.
   * `not_in` is the compiler's negation, so a ticket with neither is kept.
   *
   * R9: an id that names a standard category also matches the other boards' copies of the same
   * standard row, so one filter entry spans every ITIL board and a stored id keeps matching.
   */
  category: (alias, value, _now, _operator, tenant) => {
    const ids = list(value);
    if (ids.length === 0) return { sql: 'FALSE', bindings: [] };
    const onCategory = sameCategoryOrStandardCopy(alias, 'category_id', ids, tenant);
    const onSubcategory = sameCategoryOrStandardCopy(alias, 'subcategory_id', ids, tenant);
    return {
      sql: `COALESCE(${onCategory.sql} OR ${onSubcategory.sql}, FALSE)`,
      bindings: [...onCategory.bindings, ...onSubcategory.bindings],
    };
  },

  /**
   * `category_id` and `subcategory_id` as the checklist apply rules and the saved-view rows name
   * them: a column comparison, widened by R9 so a standard category matches every board's copy of
   * the same standard row. A category with no standard link behaves exactly as the column did.
   *
   * They are computed rather than plain columns *because* of R9: a checklist rule's category
   * predicate is evaluated here (`shared/lib/ticketChecklists/applyTemplates.ts` compiles the rule
   * against this schema), not in the ticket list's legacy-filter codec.
   */
  category_id: (alias, value, _nowIso, operator, tenant) => categoryColumnFragment(alias, 'category_id', value, operator, tenant),
  subcategory_id: (alias, value, _nowIso, operator, tenant) => categoryColumnFragment(alias, 'subcategory_id', value, operator, tenant),

  /**
   * `sla_state equals on_track|breached|paused`. `breached` is the shared definition in
   * ticketSlaSql.ts, the same one the board header's breach count reads.
   */
  sla_state: (alias, value, nowIso) => {
    switch (scalar(value)) {
      case 'breached':
        return {
          sql: `COALESCE(${ticketSlaBreachedSql(alias)}, FALSE)`,
          bindings: [nowIso, nowIso],
        };
      case 'at_risk':
        return ticketSlaAtRiskSql(alias, nowIso);
      case 'paused':
        return {
          sql: '?? IS NOT NULL AND ?? IS NOT NULL',
          bindings: [`${alias}.sla_policy_id`, `${alias}.sla_paused_at`],
        };
      case 'on_track':
        return {
          sql: `?? IS NOT NULL AND ?? IS NULL
            AND (?? IS NOT NULL OR ?? IS NULL OR ?? >= ?::timestamptz)
            AND (?? IS NOT NULL OR ?? IS NULL OR ?? >= ?::timestamptz)
            AND (?? IS NULL OR ?? = TRUE)
            AND (?? IS NULL OR ?? = TRUE)`,
          bindings: [
            `${alias}.sla_policy_id`,
            `${alias}.sla_paused_at`,
            `${alias}.sla_response_at`,
            `${alias}.sla_response_due_at`,
            `${alias}.sla_response_due_at`,
            nowIso,
            `${alias}.sla_resolution_at`,
            `${alias}.sla_resolution_due_at`,
            `${alias}.sla_resolution_due_at`,
            nowIso,
            `${alias}.sla_response_met`,
            `${alias}.sla_response_met`,
            `${alias}.sla_resolution_met`,
            `${alias}.sla_resolution_met`,
          ],
        };
      default:
        return { sql: 'FALSE', bindings: [] };
    }
  },

  sla_at_risk_at: (alias, value) => ticketSlaAtRiskSql(alias, String(scalar(value))),

  sla_measured: (alias, value) => ({
    sql: '(?? IS NOT NULL OR ?? IS NOT NULL) = ?',
    bindings: [`${alias}.sla_response_met`, `${alias}.sla_resolution_met`, scalar(value)],
  }),

  sla_recorded_breach: (alias, value) => ({
    sql: '(?? IS FALSE OR ?? IS FALSE) = ?',
    bindings: [`${alias}.sla_response_met`, `${alias}.sla_resolution_met`, scalar(value)],
  }),

  open_before: (alias, value, _now, _op, tenant) => {
    const audit = tenantScope('__ca', alias, tenant);
    const status = tenantScope('__cs', '__ca', tenant);
    const before = scalar(value);
    const transitionStatus = (side: 'old' | 'new', comparison: '<' | '>=', direction: 'ASC' | 'DESC') =>
      `(SELECT __cs.is_closed FROM ticket_audit_logs AS __ca
        JOIN statuses AS __cs ON ${status.sql} AND __cs.status_id::text = __ca.changes->'status_id'->>'${side}'
        WHERE ${audit.sql} AND __ca.ticket_id = ?? AND __ca.occurred_at ${comparison} ?::timestamptz
        ORDER BY __ca.occurred_at ${direction}, __ca.created_at ${direction}, __ca.audit_id ${direction} LIMIT 1)`;
    const bindings = [...status.bindings, ...audit.bindings, `${alias}.ticket_id`, before];
    return {
      sql: `NOT COALESCE(${transitionStatus('old', '>=', 'ASC')}, ${transitionStatus('new', '<', 'DESC')}, ?? < ?::timestamptz, FALSE)`,
      bindings: [...bindings, ...bindings, `${alias}.closed_at`, before],
    };
  },

  closed_in_period: (alias, value, _now, _op, tenant) => {
    const bounds = list(value);
    if (bounds.length < 1 || bounds.length > 2) return { sql: 'FALSE', bindings: [] };
    const audit = tenantScope('__ha', alias, tenant);
    const next = tenantScope('__hn', '__ha', tenant);
    const previous = tenantScope('__ho', '__ha', tenant);
    const upper = bounds.length === 2 ? ' AND ?? < ?::timestamptz' : '';
    const range = (column: string): PredicateLiteral[] => [column, bounds[0], ...(upper ? [column, bounds[1]] : [])];
    return {
      sql: `(EXISTS (SELECT 1 FROM ticket_audit_logs AS __ha
        JOIN statuses AS __hn ON ${next.sql} AND __hn.status_id::text = __ha.changes->'status_id'->>'new'
        JOIN statuses AS __ho ON ${previous.sql} AND __ho.status_id::text = __ha.changes->'status_id'->>'old'
        WHERE ${audit.sql} AND __ha.ticket_id = ?? AND __hn.is_closed IS TRUE AND __ho.is_closed IS NOT TRUE
        AND ?? >= ?::timestamptz${upper}) OR COALESCE(?? >= ?::timestamptz${upper}, FALSE))`,
      bindings: [...next.bindings, ...previous.bindings, ...audit.bindings, `${alias}.ticket_id`,
        ...range('__ha.occurred_at'), ...range(`${alias}.closed_at`)],
    };
  },

  ghost_closed: (alias, value, _now, _op, tenant) => {
    const status = tenantScope('__gs', alias, tenant);
    const statusRef = [...status.bindings, `${alias}.status_id`];
    return {
      sql: `((?? IS TRUE OR EXISTS (SELECT 1 FROM statuses AS __gs WHERE ${status.sql}
        AND __gs.status_id = ?? AND __gs.is_closed IS TRUE))
        AND NOT EXISTS (SELECT 1 FROM statuses AS __gs WHERE ${status.sql}
        AND __gs.status_id = ?? AND LOWER(__gs.name) IN ('cancelled', 'canceled', 'void'))) = ?`,
      bindings: [`${alias}.is_closed`, ...statusRef, ...statusRef, scalar(value)],
    };
  },

  has_materials: (alias, value, _now, _op, tenant) => {
    const material = tenantScope('__tm', alias, tenant);
    return {
      sql: `EXISTS (SELECT 1 FROM ticket_materials AS __tm WHERE ${material.sql}
        AND __tm.ticket_id = ??) = ?`,
      bindings: [...material.bindings, `${alias}.ticket_id`, scalar(value)],
    };
  },

  /**
   * `involves_user equals <user id>`: the user is the assignee, an additional agent
   * (ticket_resources), or a member of the assigned team. Backs "assigned to me".
   */
  involves_user: (alias, value, _now, _operator, tenant) => {
    const userId = scalar(value);
    const tr = tenantScope('__tr', alias, tenant);
    const tm = tenantScope('__tm', alias, tenant);
    return {
      sql: `(?? = ?
        OR EXISTS (SELECT 1 FROM ticket_resources AS __tr WHERE ${tr.sql}
          AND __tr.ticket_id = ?? AND __tr.additional_user_id = ?)
        OR EXISTS (SELECT 1 FROM team_members AS __tm WHERE ${tm.sql}
          AND __tm.team_id = ?? AND __tm.user_id = ?))`,
      bindings: [
        `${alias}.assigned_to`,
        userId,
        ...tr.bindings,
        `${alias}.ticket_id`,
        userId,
        ...tm.bindings,
        `${alias}.assigned_team_id`,
        userId,
      ],
    };
  },

  /**
   * `seat_responsibility equals client_it|msp`: who is responsible for a ticket of a client in a live
   * co-managed seat arrangement (`co_managed_seat_ticket_work`, see seatTicketWork). A ticket with no
   * work row is the MSP's. A work row written under an earlier arrangement does not count: under the
   * client's current arrangement the ticket starts with the MSP. A ticket whose client has no live
   * arrangement has no responsibility, so it matches neither value.
   */
  seat_responsibility: (alias, value, _now, _operator, tenant) => {
    const sa = tenantScope('__sa', alias, tenant);
    const sw = tenantScope('__sw', alias, tenant);
    const live = `EXISTS (SELECT 1 FROM co_managed_seat_arrangements AS __sa WHERE ${sa.sql}
        AND __sa.client_id = ?? AND __sa.state = 'active'`;
    const clientIt = `EXISTS (SELECT 1 FROM co_managed_seat_ticket_work AS __sw WHERE ${sw.sql}
        AND __sw.ticket_id = ?? AND __sw.responsibility = 'client_it'
        AND EXISTS (SELECT 1 FROM co_managed_seat_arrangements AS __sa WHERE ${sa.sql}
          AND __sa.arrangement_id = __sw.arrangement_id AND __sa.client_id = ?? AND __sa.state = 'active'))`;
    const itBindings = [...sw.bindings, `${alias}.ticket_id`, ...sa.bindings, `${alias}.client_id`];
    switch (scalar(value)) {
      case 'client_it':
        return { sql: clientIt, bindings: itBindings };
      case 'msp':
        return { sql: `${live}) AND NOT ${clientIt}`, bindings: [...sa.bindings, `${alias}.client_id`, ...itBindings] };
      default:
        return { sql: 'FALSE', bindings: [] };
    }
  },
  } satisfies Record<string, Resolver>;
})();

/**
 * Tenant scope of a subquery row: correlated to the outer row and, when the tenant is known, also
 * filtered by value. Citus cannot route a subquery under OR that is only correlated. A function
 * declaration so both the resolvers above and the R9 helpers below share the one definition.
 */
function tenantScope(subAlias: string, alias: string, tenant: string | undefined): SqlFragment {
  return tenant === undefined
    ? { sql: `${subAlias}.tenant = ??`, bindings: [`${alias}.tenant`] }
    : { sql: `${subAlias}.tenant = ? AND ${subAlias}.tenant = ??`, bindings: [tenant, `${alias}.tenant`] };
}

/**
 * R9. "This category, or any board's copy of the same standard category."
 *
 * A category id with a `standard_category_id` names a standard category, and every ITIL board owns
 * its own copy of it (D9); a stored filter, link or rule holding one board's copy must keep
 * matching the same tickets on every board. The migration journal retains the identity of old
 * rows whose links were cleared; boardless settings intentionally still name those ids. Other
 * custom ids match themselves only.
 *
 * Both category rows are tenant-scoped through `tenantScope`, so a known tenant pins them by value
 * and Citus can route the subquery even under OR.
 */
export function sameCategoryOrStandardCopy(alias: string, column: string, ids: PredicateLiteral[], tenant: string | undefined): SqlFragment {
  if (!ids.length) return { sql: 'FALSE', bindings: [] };
  const marks = ids.map(() => '?').join(', ');
  const target = tenantScope('__ctarget', '__cself', tenant);
  const self = tenantScope('__cself', alias, tenant);
  const historical = tenantScope('__cremap', '__cself', tenant);
  return {
    sql: `(?? IN (${marks}) OR EXISTS (
      SELECT 1 FROM categories AS __cself
      WHERE ${self.sql}
        AND __cself.category_id = ??
        AND __cself.standard_category_id IS NOT NULL
        AND (EXISTS (
          SELECT 1 FROM categories AS __ctarget
          WHERE ${target.sql}
            AND __ctarget.standard_category_id = __cself.standard_category_id
            AND __ctarget.category_id IN (${marks}))
          OR EXISTS (
          SELECT 1 FROM itil_category_remap AS __cremap
          WHERE ${historical.sql}
            AND __cremap.standard_category_id = __cself.standard_category_id
            AND __cremap.old_category_id IN (${marks})))))`,
    bindings: [
      `${alias}.${column}`, ...ids,
      ...self.bindings, `${alias}.${column}`,
      ...target.bindings, ...ids,
      ...historical.bindings, ...ids,
    ],
  };
}

/** The column operators of `category_id`/`subcategory_id`, widened by R9. */
function categoryColumnFragment(
  alias: string,
  column: string,
  value: PredicateValue | undefined,
  operator: PredicateOperator,
  tenant: string | undefined
): SqlFragment {
  const colBinding = `${alias}.${column}`;
  if (operator === 'is_not_empty') {
    return { sql: '?? IS NOT NULL', bindings: [colBinding] };
  }

  const ids = list(value).filter((id) => id !== null && id !== undefined);
  if (operator === 'in') {
    if (ids.length === 0) return { sql: 'FALSE', bindings: [] };
    const match = sameCategoryOrStandardCopy(alias, column, ids, tenant);
    return { sql: `COALESCE(${match.sql}, FALSE)`, bindings: match.bindings };
  }

  // `equals`/`not_equals` against null ask "is there a value", as every column does.
  if (ids.length === 0) {
    if (operator === 'not_equals') return { sql: '?? IS NOT NULL', bindings: [colBinding] };
    return { sql: '?? IS NULL', bindings: [colBinding] };
  }

  const match = sameCategoryOrStandardCopy(alias, column, [ids[0]], tenant);
  if (operator === 'not_equals') {
    return {
      sql: `COALESCE(?? IS NOT NULL AND NOT ${match.sql}, FALSE)`,
      bindings: [colBinding, ...match.bindings],
    };
  }
  return { sql: `COALESCE(${match.sql}, FALSE)`, bindings: match.bindings };
}

export type TicketComputedAttributeName = keyof typeof COMPUTED_RESOLVERS;

/** Static facts about each computed attribute; the test asserts this is the complete set. */
const COMPUTED_META: Record<TicketComputedAttributeName, Pick<ComputedAttribute, 'type' | 'operators'>> = {
  title_folded: { type: 'string', operators: ['equals', 'not_equals', 'contains', 'starts_with', 'ends_with', 'not_contains', 'not_starts_with', 'not_ends_with', 'is_empty', 'is_not_empty'] },
  description_folded: { type: 'string', operators: ['equals', 'not_equals', 'contains', 'starts_with', 'ends_with', 'not_contains', 'not_starts_with', 'not_ends_with', 'is_empty', 'is_not_empty'] },
  time_entry_report_window: { type: 'string', operators: ['in'] },
  email_processed_window: { type: 'string', operators: ['in'] },
  team_activity_window: { type: 'string', operators: ['in'] },
  sla_target_sample: { type: 'string', operators: ['equals'] },
  from_service_request: { type: 'boolean', operators: ['equals'] },
  service_request_definition_id: { type: 'uuid', operators: ['equals', 'in', 'is_empty', 'is_not_empty'] },
  board_inactive: { type: 'boolean', operators: ['equals'] },
  status_closed: { type: 'boolean', operators: ['equals'] },
  status_name: { type: 'string', operators: ['equals'] },
  category: { type: 'uuid', operators: ['in', 'not_in'] },
  category_id: { type: 'uuid', operators: ['equals', 'not_equals', 'in', 'not_in', 'is_empty', 'is_not_empty'] },
  subcategory_id: { type: 'uuid', operators: ['equals', 'not_equals', 'in', 'not_in', 'is_empty', 'is_not_empty'] },
  sla_state: { type: 'string', operators: ['equals'] },
  sla_at_risk_at: { type: 'timestamp', operators: ['equals'] },
  sla_measured: { type: 'boolean', operators: ['equals'] },
  sla_recorded_breach: { type: 'boolean', operators: ['equals'] },
  open_before: { type: 'timestamp', operators: ['equals'] },
  closed_in_period: { type: 'timestamp', operators: ['in'] },
  ghost_closed: { type: 'boolean', operators: ['equals'] },
  has_materials: { type: 'boolean', operators: ['equals'] },
  involves_user: { type: 'uuid', operators: ['equals'] },
  seat_responsibility: { type: 'string', operators: ['equals'] },
};

export const TICKET_COMPUTED_ATTRIBUTES = Object.keys(COMPUTED_RESOLVERS) as TicketComputedAttributeName[];

const computed = (name: TicketComputedAttributeName, nowIso: () => string): ComputedAttribute => ({
  kind: 'computed',
  name,
  ...COMPUTED_META[name],
  resolve: ({ alias, value, operator, tenant }) => (COMPUTED_RESOLVERS[name] as Resolver)(alias, value, nowIso(), operator, tenant),
});

const uuidColumn = (column: string, operators?: ComputedAttribute['operators']): Attribute => ({
  kind: 'column',
  column,
  type: 'uuid',
  ...(operators ? { operators } : {}),
});

/**
 * Builds the ticket query schema. `nowIso` is read when an SLA clause compiles, so tests can pin the
 * clock; the default reads the wall clock.
 */
export function createTicketQuerySchema(nowIso: () => string = () => new Date().toISOString()): QuerySchema {
  return {
    table: 'tickets',
    children: { childColumn: 'master_ticket_id', parentColumn: 'ticket_id' },
    attributes: {
      ticket_origin: { kind: 'column', column: 'ticket_origin', type: 'string', castToText: true, operators: ['equals', 'not_equals', 'in', 'not_in', 'is_empty', 'is_not_empty'] },
      title_folded: computed('title_folded', nowIso),
      description_folded: computed('description_folded', nowIso),
      from_service_request: computed('from_service_request', nowIso),
      service_request_definition_id: computed('service_request_definition_id', nowIso),
      ticket_id: uuidColumn('ticket_id', ['in']),
      board_id: uuidColumn('board_id'),
      status_id: uuidColumn('status_id'),
      client_id: uuidColumn('client_id'),
      sla_response_met: { kind: 'column', column: 'sla_response_met', type: 'boolean' },
      sla_resolution_met: { kind: 'column', column: 'sla_resolution_met', type: 'boolean' },
      priority_id: uuidColumn('priority_id'),
      category_id: computed('category_id', nowIso),
      subcategory_id: computed('subcategory_id', nowIso),
      location_id: uuidColumn('location_id', ['equals', 'in', 'not_in', 'is_empty', 'is_not_empty']),
      contact_group_id: uuidColumn('contact_group_id', ['equals', 'in', 'not_in', 'is_empty', 'is_not_empty']),
      assigned_to: uuidColumn('assigned_to'),
      assigned_team_id: uuidColumn('assigned_team_id'),
      master_ticket_id: uuidColumn('master_ticket_id', ['is_empty', 'is_not_empty']),
      sla_policy_id: uuidColumn('sla_policy_id', ['equals', 'is_empty', 'is_not_empty']),
      due_date: { kind: 'column', column: 'due_date', type: 'timestamp' },
      entered_at: { kind: 'column', column: 'entered_at', type: 'timestamp' },
      closed_at: { kind: 'column', column: 'closed_at', type: 'timestamp' },
      response_state: { kind: 'column', column: 'response_state', type: 'string', castToText: true, operators: ['equals', 'not_equals', 'in', 'not_in', 'is_empty', 'is_not_empty'] },
      tags: tagSet({ taggedType: 'ticket', local: 'ticket_id' }),
      board_inactive: computed('board_inactive', nowIso),
      status_closed: computed('status_closed', nowIso),
      status_name: computed('status_name', nowIso),
      category: computed('category', nowIso),
      time_entry_report_window: computed('time_entry_report_window', nowIso),
      email_processed_window: computed('email_processed_window', nowIso),
      team_activity_window: computed('team_activity_window', nowIso),
      sla_target_sample: computed('sla_target_sample', nowIso),
      sla_started_at: { kind: 'column', column: 'sla_started_at', type: 'timestamp', operators: ['is_not_empty'] },
      sla_response_at: { kind: 'column', column: 'sla_response_at', type: 'timestamp', operators: ['is_not_empty'] },
      sla_resolution_at: { kind: 'column', column: 'sla_resolution_at', type: 'timestamp', operators: ['is_not_empty'] },
      sla_state: computed('sla_state', nowIso),
      sla_at_risk_at: computed('sla_at_risk_at', nowIso),
      sla_measured: computed('sla_measured', nowIso),
      sla_recorded_breach: computed('sla_recorded_breach', nowIso),
      open_before: computed('open_before', nowIso),
      closed_in_period: computed('closed_in_period', nowIso),
      ghost_closed: computed('ghost_closed', nowIso),
      has_materials: computed('has_materials', nowIso),
      involves_user: computed('involves_user', nowIso),
      seat_responsibility: computed('seat_responsibility', nowIso),
    },
    relations: {
      client: {
        kind: 'one',
        table: 'clients',
        local: 'client_id',
        foreign: 'client_id',
        attributes: {
          id: uuidColumn('client_id', ['equals', 'in', 'not_in']),
          tags: tagSet({ taggedType: 'client', local: 'client_id' }),
        },
      },
      contact: {
        kind: 'one',
        table: 'contacts',
        local: 'contact_name_id',
        foreign: 'contact_name_id',
        attributes: {
          id: uuidColumn('contact_name_id', ['equals', 'in']),
          tags: tagSet({ taggedType: 'contact', local: 'contact_name_id' }),
          // "Where the requester works", as a set: a person can be linked to several locations, so
          // `in` means "linked to any of these" exactly as a tag clause does.
          locations: {
            kind: 'set',
            table: 'contact_locations',
            local: 'contact_name_id',
            foreign: 'contact_name_id',
            valueColumn: 'location_id',
            valueType: 'uuid',
          },
        },
      },
    },
  };
}

/** Validation-only instance (path and operator checks never read the clock). */
export const ticketQuerySchema: QuerySchema = createTicketQuerySchema();
