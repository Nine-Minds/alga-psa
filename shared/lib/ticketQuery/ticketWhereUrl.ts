import { PREDICATE_OPERATORS, operatorTakesValue, validateClause } from '@alga-psa/predicates';
import type { PredicateClause, PredicateGroup, PredicateLiteral, PredicateOperator } from '@alga-psa/predicates';
import { ticketQuerySchema } from './ticketQuerySchema';

export const TICKET_WHERE_MAX_CLAUSES = 50;
/** Most values a `ticket_id in [...]` clause may carry (live-change focus; also caps `newTicketIds`). */
export const TICKET_WHERE_MAX_TICKET_IDS = 200;

/** Message for a `ticket_id` clause carrying more than TICKET_WHERE_MAX_TICKET_IDS values, else null. */
export const ticketIdClauseIssue = (clause: PredicateClause): string | null =>
  clause.path === 'ticket_id' && Array.isArray(clause.value) && clause.value.length > TICKET_WHERE_MAX_TICKET_IDS
    ? `A ticket_id clause may list at most ${TICKET_WHERE_MAX_TICKET_IDS} values`
    : null;

/**
 * The URL form of a ticket `where`:
 *
 *     v1:<path>:<op>[:<value>,<value>...];<path>:<op>...
 *
 * The version prefix appears once; clauses are `;`-separated (a flat `and` group is the only shape
 * tickets store). Every component is percent-encoded, so path, operator and values never contain a
 * raw `:`, `;` or `,`. No base64, no second form. Bare `true` / `false` / `null` / numbers are those
 * literals; a string that would read as one is written with a leading `~` (a real leading `~` is
 * `%7E`). Unknown versions and malformed clauses are dropped, and counted for the toast.
 */
export const TICKET_WHERE_URL_VERSION = 'v1';

const OPERATORS = new Set<string>(PREDICATE_OPERATORS);
const RESERVED_WORD = /^(true|false|null|-?\d+(\.\d+)?)$/;

const encodePart = (text: string): string => encodeURIComponent(text).replace(/~/g, '%7E');

function encodeLiteral(value: PredicateLiteral): string {
  if (value === null) return 'null';
  if (typeof value === 'boolean' || typeof value === 'number') return String(value);
  return RESERVED_WORD.test(value) ? `~${encodePart(value)}` : encodePart(value);
}

function decodeLiteral(raw: string): PredicateLiteral {
  if (raw === 'null') return null;
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  if (/^-?\d+(\.\d+)?$/.test(raw)) return Number(raw);
  return decodeURIComponent(raw.startsWith('~') ? raw.slice(1) : raw);
}

export function encodeTicketWhere(where: PredicateGroup | undefined): string {
  const clauses = (where?.clauses ?? []).filter((node): node is PredicateClause => 'path' in node);
  if (clauses.length === 0) return '';
  const body = clauses.map((clause) => {
    const head = `${encodePart(clause.path)}:${clause.operator}`;
    if (!operatorTakesValue(clause.operator) || clause.value === undefined) return head;
    const values = Array.isArray(clause.value) ? clause.value : [clause.value];
    return `${head}:${values.map(encodeLiteral).join(',')}`;
  });
  return `${TICKET_WHERE_URL_VERSION}:${body.join(';')}`;
}

export interface DecodedTicketWhere {
  where?: PredicateGroup;
  /** Clauses (or a whole unreadable value) that could not be applied. */
  dropped: number;
}

/**
 * Parses a `where` URL value. Never throws; anything unreadable is dropped and counted.
 * Strict syntax also counts empty clauses and unexpected fields as dropped.
 */
export function decodeTicketWhere(raw: string | null | undefined, { strict = false } = {}): DecodedTicketWhere {
  if (!raw || raw.trim() === '') return { dropped: 0 };
  const prefix = `${TICKET_WHERE_URL_VERSION}:`;
  if (!raw.startsWith(prefix)) return { dropped: 1 };

  const clauses: PredicateClause[] = [];
  let dropped = 0;
  for (const chunk of raw.slice(prefix.length).split(';')) {
    if (chunk === '' && !strict) continue;
    try {
      const parts = chunk.split(':');
      const [rawPath, operator, rawValues] = parts;
      if (!rawPath || !operator || !OPERATORS.has(operator)) throw new Error('bad clause');
      const op = operator as PredicateOperator;
      const clause: PredicateClause = { path: decodeURIComponent(rawPath), operator: op };
      const takesValue = operatorTakesValue(op);
      if (strict && parts.length !== (takesValue ? 3 : 2)) throw new Error('bad clause shape');
      if (takesValue) {
        if (rawValues === undefined) throw new Error('missing value');
        const values = rawValues.split(',').map(decodeLiteral);
        clause.value = values.length === 1 && !LIST_OPERATORS.has(op) ? values[0] : values;
      }
      if (validateClause(ticketQuerySchema, clause) || ticketIdClauseIssue(clause)
        || (strict && !hasValidReportClauseValue(clause))) {
        throw new Error('invalid clause');
      }
      clauses.push(clause);
    } catch {
      dropped += 1;
    }
  }
  const capped = clauses.slice(0, TICKET_WHERE_MAX_CLAUSES);
  dropped += clauses.length - capped.length;
  return capped.length > 0 ? { where: { join: 'and', clauses: capped }, dropped } : { dropped };
}

const LIST_OPERATORS = new Set<string>(['in', 'not_in']);

export type TimeEntryReportWindow =
  | ['work_date', from: string, to: string]
  | ['start_time', asOf: string, days: string];

export function readTimeEntryReportWindow(value: PredicateClause['value']): TimeEntryReportWindow | undefined {
  if (!Array.isArray(value) || value.length !== 3) return;
  const [kind, start, end] = value;
  if (typeof start !== 'string') return;
  const isIso = (text: string) => {
    const date = new Date(text);
    return Number.isFinite(date.getTime()) && date.toISOString() === text;
  };
  const isDay = (text: string) => /^\d{4}-\d{2}-\d{2}$/.test(text) && isIso(`${text}T00:00:00.000Z`);
  if (kind === 'work_date' && typeof end === 'string' && isDay(start) && isDay(end) && start <= end) {
    return [kind, start, end];
  }
  // The schema stores string arguments. Parse only the report's existing presets.
  if (kind === 'start_time' && isIso(start) && (end === '7' || end === '30' || end === '90')) {
    return [kind, start, end];
  }
}

// These computed report predicates accept ordered arguments. Their schema
// validates the literal types, but the whole argument list must be meaningful.
function hasValidReportClauseValue({ path, value }: PredicateClause): boolean {
  const isTimestamp = (part: unknown) => typeof part === 'string' && Number.isFinite(Date.parse(part));
  if (path === 'email_processed_window' || path === 'team_activity_window') {
    if (!Array.isArray(value)) return false;
    const [from, to, provider, sample] = value;
    if (!isTimestamp(from) || (to !== '' && !isTimestamp(to))) return false;
    if (path === 'team_activity_window') return value.length === 2;
    return (provider === '' || (typeof provider === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(provider))) &&
      (value.length === 3 || (value.length === 4 && sample === 'ticket_creation'));
  }
  if (path === 'time_entry_report_window') return Boolean(readTimeEntryReportWindow(value));
  if (path === 'sla_target_sample') return value === 'response' || value === 'resolution';
  if (path === 'closed_in_period') return Array.isArray(value) && (value.length === 1 || value.length === 2);
  return true;
}
