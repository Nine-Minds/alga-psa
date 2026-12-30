import type { Knex } from 'knex';
import type { AuthorizationEvaluationInput, AuthorizationRecord } from './contracts';
import type { RelationshipSqlContext } from './relationshipTemplates';

// ---------------------------------------------------------------------------
// Record guards: conditions on a record's own attributes or on the records it is attached to.
//
// A relationship template answers "does this record belong to the subject's scope". A guard answers a
// question about the record itself: its audience, or the tickets a document is attached to. Like a template,
// each guard is defined ONCE with two facets, so the JS kernel and the SQL compiler cannot drift:
//   - matches(): evaluated against the record the kernel was given
//   - compileSql(): the same predicate, pushed into a list query through the resource's adapter
//
// Guards are carried by built-in resolver rules (`constraintKey`). They are not bundle constraints, so a
// bundle cannot name one and the bundle compiler never sees one.
//
// Both facets fail closed. A record that does not carry the attribute a guard reads fails the guard in JS,
// and a resource whose adapter does not map the attribute matches no row in SQL.
// ---------------------------------------------------------------------------

// LEVERAGE: friction client-visible-guard-outside-registry — `client_visible_only` is the same kind of guard (record attribute, JS + SQL
// facet) but is evaluated in bundleProvider, builtinResolverEvaluation and compileBundleRuleSql; it belongs in this registry.
export const RECORD_GUARD_KEYS = [
  /** The record's audience is `client` or `public`; an `internal` record is hidden. */
  'external_audience_only',
  /** Every ticket the record is attached to is one the rule's client and boards admit. Attached to none is fine. */
  'attached_tickets_in_scope',
  /** The record is marked client-visible, or it is attached to a ticket the rule's client and boards admit. */
  'client_visible_or_in_scope_ticket',
  /**
   * The record's OWN client restriction admits the rule's clients: a knowledge base article is either
   * unrestricted or names one of them. A restricted record whose client list is unknown is refused.
   */
  'client_scope_in_scope',
  /** The record's audience is `shared_it` or `requester`: the two a co-managed seat technician may read. */
  'shared_audience',
  /**
   * Every ticket the record is attached to is one the rule's client and boards admit, AND every project task it is
   * attached to belongs to one of the rule's shared projects (`selectedProjectIds`). Attached to neither is fine.
   */
  'attached_parents_in_scope',
] as const;

export type RecordGuardKey = (typeof RECORD_GUARD_KEYS)[number];

export function isRecordGuardKey(value: unknown): value is RecordGuardKey {
  return typeof value === 'string' && (RECORD_GUARD_KEYS as readonly string[]).includes(value);
}

/** The audiences a seat technician and other external readers may see. */
export const EXTERNAL_AUDIENCES = ['client', 'public'] as const;

/**
 * The content audiences a co-managed seat technician may read (`shared_audience`). The third audience,
 * `organization_private`, is the MSP's own and is never in this list.
 */
export const SHARED_AUDIENCES = ['shared_it', 'requester'] as const;

/** What a guard needs from the rule that carries it. */
export interface RecordGuardRule {
  selectedClientIds?: string[];
  selectedBoardIds?: string[];
  /** The projects shared with the reader; read by `attached_parents_in_scope`. Absent means none are shared. */
  selectedProjectIds?: string[];
}

/** A project task a record is attached to, as the kernel's record carries it (`record.attachedProjectTasks`). */
export interface AttachedProjectTaskRef {
  projectId: string | null;
}

/** A ticket a record is attached to, as the kernel's record carries it (`record.attachedTickets`). */
export interface AttachedTicketRef {
  clientId: string | null;
  boardId: string | null;
}

/** The tickets a rule admits: its clients and boards must both hold. */
export interface TicketScope {
  clientIds: string[];
  boardIds: string[];
}

/** Which of a record's attached tickets must be in scope. */
export type AttachedTicketQuantifier = 'every' | 'some';

interface RecordGuardDef {
  matches(rule: RecordGuardRule, record: AuthorizationRecord): boolean;
  compileSql(builder: Knex.QueryBuilder, rule: RecordGuardRule, ctx: RelationshipSqlContext): void;
}

function deny(builder: Knex.QueryBuilder): void {
  builder.whereRaw('1 = 0');
}

function attachedTickets(record: AuthorizationRecord): AttachedTicketRef[] | null {
  const value = record.attachedTickets;
  if (!Array.isArray(value)) return null;
  return value.map((ticket) => {
    const candidate = (typeof ticket === 'object' && ticket !== null ? ticket : {}) as Record<string, unknown>;
    return {
      clientId: typeof candidate.clientId === 'string' ? candidate.clientId : null,
      boardId: typeof candidate.boardId === 'string' ? candidate.boardId : null,
    };
  });
}

function attachedProjectTasks(record: AuthorizationRecord): AttachedProjectTaskRef[] | null {
  const value = record.attachedProjectTasks;
  if (!Array.isArray(value)) return null;
  return value.map((task) => {
    const candidate = (typeof task === 'object' && task !== null ? task : {}) as Record<string, unknown>;
    return { projectId: typeof candidate.projectId === 'string' && candidate.projectId.length > 0 ? candidate.projectId : null };
  });
}

function ticketInScope(ticket: AttachedTicketRef, scope: TicketScope): boolean {
  return Boolean(ticket.clientId && ticket.boardId &&
    scope.clientIds.includes(ticket.clientId) && scope.boardIds.includes(ticket.boardId));
}

function scopeOf(rule: RecordGuardRule): TicketScope {
  return { clientIds: rule.selectedClientIds ?? [], boardIds: rule.selectedBoardIds ?? [] };
}

function applyAttachedTickets(
  builder: Knex.QueryBuilder,
  rule: RecordGuardRule,
  ctx: RelationshipSqlContext,
  quantifier: AttachedTicketQuantifier
): void {
  if (!ctx.adapter.applyAttachedTickets) {
    deny(builder);
    return;
  }
  ctx.adapter.applyAttachedTickets(builder, scopeOf(rule), quantifier);
}

function applyAttachedProjectTasks(builder: Knex.QueryBuilder, rule: RecordGuardRule, ctx: RelationshipSqlContext): void {
  if (!ctx.adapter.applyAttachedProjectTasks) {
    deny(builder);
    return;
  }
  ctx.adapter.applyAttachedProjectTasks(builder, rule.selectedProjectIds ?? []);
}

/**
 * A record's own client restriction, as the kernel's record carries it:
 * `clientScope` plus the clients a `restricted` record names.
 */
function restrictedClientIds(record: AuthorizationRecord): string[] | null {
  if (record.clientScope !== 'restricted') return null;
  const value = record.restrictedClientIds;
  if (!Array.isArray(value)) return [];
  return value.filter((id): id is string => typeof id === 'string' && id.length > 0);
}

const RECORD_GUARDS: Record<RecordGuardKey, RecordGuardDef> = {
  external_audience_only: {
    matches: (_rule, record) =>
      typeof record.audience === 'string' && (EXTERNAL_AUDIENCES as readonly string[]).includes(record.audience),
    compileSql: (builder, _rule, ctx) => {
      if (!ctx.adapter.audienceColumn) {
        deny(builder);
        return;
      }
      builder.whereIn(ctx.adapter.audienceColumn, [...EXTERNAL_AUDIENCES]);
    },
  },
  attached_tickets_in_scope: {
    matches: (rule, record) => {
      const tickets = attachedTickets(record);
      if (!tickets) return false;
      const scope = scopeOf(rule);
      return tickets.every((ticket) => ticketInScope(ticket, scope));
    },
    compileSql: (builder, rule, ctx) => applyAttachedTickets(builder, rule, ctx, 'every'),
  },
  shared_audience: {
    // `audienceColumn` / `record.audience` are one attribute per resource, in that resource's own vocabulary:
    // a knowledge base article says client/public/internal, a document says shared_it/requester/organization_private.
    // A guard accepts only the values it names, so pointing the wrong guard at a resource fails closed
    // (`external_audience_only` on a document matches no row; `shared_audience` on an article matches none).
    matches: (_rule, record) =>
      typeof record.audience === 'string' && (SHARED_AUDIENCES as readonly string[]).includes(record.audience),
    compileSql: (builder, _rule, ctx) => {
      if (!ctx.adapter.audienceColumn) {
        deny(builder);
        return;
      }
      builder.whereIn(ctx.adapter.audienceColumn, [...SHARED_AUDIENCES]);
    },
  },
  attached_parents_in_scope: {
    matches: (rule, record) => {
      const tickets = attachedTickets(record);
      const tasks = attachedProjectTasks(record);
      if (!tickets || !tasks) return false;
      const scope = scopeOf(rule);
      const projectIds = rule.selectedProjectIds ?? [];
      return tickets.every((ticket) => ticketInScope(ticket, scope)) &&
        tasks.every((task) => task.projectId !== null && projectIds.includes(task.projectId));
    },
    compileSql: (builder, rule, ctx) => {
      // Both halves are NOT EXISTS ("every"); an absent hook denies the whole guard rather than skipping a half.
      if (!ctx.adapter.applyAttachedTickets || !ctx.adapter.applyAttachedProjectTasks) {
        deny(builder);
        return;
      }
      applyAttachedTickets(builder, rule, ctx, 'every');
      applyAttachedProjectTasks(builder, rule, ctx);
    },
  },
  client_scope_in_scope: {
    matches: (rule, record) => {
      const allowed = restrictedClientIds(record);
      // Not restricted: nothing to check. Restricted with no readable client: refused.
      if (allowed === null) return true;
      return (rule.selectedClientIds ?? []).some((clientId) => allowed.includes(clientId));
    },
    compileSql: (builder, rule, ctx) => {
      if (!ctx.adapter.applyClientScopeRestriction) {
        deny(builder);
        return;
      }
      ctx.adapter.applyClientScopeRestriction(builder, rule.selectedClientIds ?? []);
    },
  },
  client_visible_or_in_scope_ticket: {
    matches: (rule, record) => {
      if (record.is_client_visible === true) return true;
      const scope = scopeOf(rule);
      return (attachedTickets(record) ?? []).some((ticket) => ticketInScope(ticket, scope));
    },
    compileSql: (builder, rule, ctx) => {
      builder.where(function visibleOrViaTicket(this: Knex.QueryBuilder) {
        if (ctx.adapter.clientVisibleColumn) this.where(ctx.adapter.clientVisibleColumn, true);
        else deny(this);
        this.orWhere(function viaTicket(this: Knex.QueryBuilder) {
          applyAttachedTickets(this, rule, ctx, 'some');
        });
      });
    },
  },
};

/** Whether the record passes the guard. Meant for a record the kernel was given; a record-less check is narrowed in SQL. */
export function evaluateRecordGuard(
  key: RecordGuardKey,
  rule: RecordGuardRule,
  input: Pick<AuthorizationEvaluationInput, 'record'>
): boolean {
  return input.record !== undefined && RECORD_GUARDS[key].matches(rule, input.record);
}

export function compileRecordGuardSql(
  builder: Knex.QueryBuilder,
  key: RecordGuardKey,
  rule: RecordGuardRule,
  ctx: RelationshipSqlContext
): void {
  RECORD_GUARDS[key].compileSql(builder, rule, ctx);
}
