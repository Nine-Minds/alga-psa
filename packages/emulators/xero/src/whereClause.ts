import { XeroWireError } from './core';

/**
 * Xero's `where` filter language, as far as the docs describe it:
 * https://developer.xero.com/documentation/best-practices/api-call-efficiencies/filtering
 * https://developer.xero.com/documentation/api/accounting/requests-and-responses
 * https://developer.xero.com/documentation/api/accounting/invoices (single `=`, `guid("…")`)
 *
 * Operators `== = != < <= > >=`, `StartsWith/EndsWith/Contains`, `AND/OR`,
 * `&&`/`||` and parentheses; string, number, boolean, `DateTime(y,m,d)` and
 * `guid("…")` literals. Inside a string `\"` is a quote and `\\` a backslash,
 * matching how the Alga client escapes values (not documented). Property names
 * match regardless of case because the docs write both `InvoiceID` and `InvoiceId`.
 *
 * Anything else is answered 400 QueryParseException so that a client which
 * starts sending a new shape fails loudly instead of matching everything.
 */
export type WherePredicate = (record: Record<string, unknown>) => boolean;

export interface WhereOptions {
  /** Lower-cased field paths compared ignoring case and accents. */
  insensitiveFields?: readonly string[];
}

type Operator = '==' | '!=' | '<' | '<=' | '>' | '>=';
type Token =
  | { kind: 'ident'; value: string }
  | { kind: 'string'; value: string }
  | { kind: 'number'; value: number }
  | { kind: 'op'; value: Operator }
  | { kind: 'and' | 'or' | 'lparen' | 'rparen' | 'comma' };
type Literal =
  | { type: 'string' | 'guid'; value: string }
  | { type: 'number' | 'date'; value: number }
  | { type: 'boolean'; value: boolean }
  | { type: 'null'; value: null };

function parseError(where: string, detail: string): XeroWireError {
  return new XeroWireError(400, {
    Type: 'QueryParseException',
    Title: 'Unsupported where clause',
    Status: 400,
    Detail: `Xero emulator cannot parse where clause "${where}": ${detail}`,
  });
}

function tokenize(where: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  while (i < where.length) {
    const rest = where.slice(i);
    const ch = where[i];
    const symbol = /^(==|!=|<=|>=|&&|\|\||=|<|>|\(|\)|,)/.exec(rest)?.[0];
    if (/\s/.test(ch)) {
      i += 1;
    } else if (symbol) {
      if (symbol === '(') tokens.push({ kind: 'lparen' });
      else if (symbol === ')') tokens.push({ kind: 'rparen' });
      else if (symbol === ',') tokens.push({ kind: 'comma' });
      else if (symbol === '&&') tokens.push({ kind: 'and' });
      else if (symbol === '||') tokens.push({ kind: 'or' });
      else tokens.push({ kind: 'op', value: (symbol === '=' ? '==' : symbol) as Operator });
      i += symbol.length;
    } else if (ch === '"') {
      let value = '';
      i += 1;
      for (;;) {
        if (i >= where.length) throw parseError(where, 'unterminated string');
        const c = where[i];
        if (c === '\\' && i + 1 < where.length) {
          value += where[i + 1];
          i += 2;
        } else if (c === '"') {
          i += 1;
          break;
        } else {
          value += c;
          i += 1;
        }
      }
      tokens.push({ kind: 'string', value });
    } else if (/^-?\d/.test(rest)) {
      const match = /^-?\d+(\.\d+)?/.exec(rest)![0];
      tokens.push({ kind: 'number', value: Number(match) });
      i += match.length;
    } else {
      const match = /^[A-Za-z_][A-Za-z0-9_.]*/.exec(rest);
      if (!match) throw parseError(where, `unexpected character '${ch}'`);
      const word = match[0];
      if (word.toUpperCase() === 'AND') tokens.push({ kind: 'and' });
      else if (word.toUpperCase() === 'OR') tokens.push({ kind: 'or' });
      else tokens.push({ kind: 'ident', value: word });
      i += word.length;
    }
  }
  return tokens;
}

function readField(record: Record<string, unknown>, path: string): unknown {
  let current: unknown = record;
  for (const part of path.split('.')) {
    if (current === null || typeof current !== 'object') return undefined;
    const object = current as Record<string, unknown>;
    const key = part in object ? part : Object.keys(object).find((name) => name.toLowerCase() === part.toLowerCase());
    current = key === undefined ? undefined : object[key];
  }
  return current;
}

const fold = (value: string) => value.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();

function compare(actual: unknown, operator: Operator, literal: Literal, insensitive: boolean): boolean {
  let left: unknown = actual;
  let right: unknown = literal.value;
  if (literal.type === 'date') left = typeof actual === 'string' ? Date.parse(actual) : undefined;
  else if (literal.type === 'number') left = typeof actual === 'number' ? actual : undefined;
  else if (literal.type === 'guid') {
    left = typeof actual === 'string' ? actual.toLowerCase() : actual;
    right = literal.value.toLowerCase();
  } else if (literal.type === 'string' && insensitive && typeof actual === 'string') {
    left = fold(actual);
    right = fold(literal.value);
  } else if (literal.type === 'null') left = actual ?? null;
  if (operator === '==') return left === right;
  if (operator === '!=') return left !== right;
  if (left === undefined || left === null || typeof left !== typeof right) return false;
  const a = left as number | string;
  const b = right as number | string;
  return operator === '<' ? a < b : operator === '<=' ? a <= b : operator === '>' ? a > b : a >= b;
}

const STRING_FUNCTIONS = {
  StartsWith: (value: string, part: string) => value.startsWith(part),
  EndsWith: (value: string, part: string) => value.endsWith(part),
  Contains: (value: string, part: string) => value.includes(part),
} as const;

export function parseWhere(where: string, options: WhereOptions = {}): WherePredicate {
  const tokens = tokenize(where);
  let pos = 0;
  const peek = () => tokens[pos];
  const insensitive = (path: string) => options.insensitiveFields?.includes(path.toLowerCase()) ?? false;

  const expect = <K extends Token['kind']>(kind: K): Extract<Token, { kind: K }> => {
    const token = tokens[pos];
    if (token?.kind !== kind) throw parseError(where, `expected ${kind}`);
    pos += 1;
    return token as Extract<Token, { kind: K }>;
  };

  const parseOr = (): WherePredicate => {
    const terms = [parseAnd()];
    while (peek()?.kind === 'or') {
      pos += 1;
      terms.push(parseAnd());
    }
    return terms.length === 1 ? terms[0] : (record) => terms.some((term) => term(record));
  };

  const parseAnd = (): WherePredicate => {
    const terms = [parseAtom()];
    while (peek()?.kind === 'and') {
      pos += 1;
      terms.push(parseAtom());
    }
    return terms.length === 1 ? terms[0] : (record) => terms.every((term) => term(record));
  };

  const parseLiteral = (): Literal => {
    const token = tokens[pos];
    pos += 1;
    if (token?.kind === 'string') return { type: 'string', value: token.value };
    if (token?.kind === 'number') return { type: 'number', value: token.value };
    if (token?.kind === 'ident') {
      const word = token.value.toLowerCase();
      if (word === 'true' || word === 'false') return { type: 'boolean', value: word === 'true' };
      if (word === 'null') return { type: 'null', value: null };
      if (word === 'guid') {
        expect('lparen');
        const value = expect('string').value;
        expect('rparen');
        return { type: 'guid', value };
      }
      if (word === 'datetime') {
        expect('lparen');
        const year = expect('number').value;
        expect('comma');
        const month = expect('number').value;
        expect('comma');
        const day = expect('number').value;
        expect('rparen');
        return { type: 'date', value: Date.UTC(year, month - 1, day) };
      }
    }
    throw parseError(where, 'expected a value');
  };

  const parseAtom = (): WherePredicate => {
    if (peek()?.kind === 'lparen') {
      pos += 1;
      const inner = parseOr();
      expect('rparen');
      return inner;
    }
    const field = expect('ident').value;
    const call = /^(.+)\.(StartsWith|EndsWith|Contains)$/.exec(field);
    if (call && peek()?.kind === 'lparen') {
      pos += 1;
      const part = expect('string').value;
      expect('rparen');
      const [, path, name] = call;
      const test = STRING_FUNCTIONS[name as keyof typeof STRING_FUNCTIONS];
      // Case-sensitivity of these functions is documented only for the contact
      // fields named in `insensitiveFields`.
      return (record) => {
        const actual = readField(record, path);
        if (typeof actual !== 'string') return false;
        return insensitive(path) ? test(fold(actual), fold(part)) : test(actual, part);
      };
    }
    const operator = expect('op').value;
    const literal = parseLiteral();
    return (record) => compare(readField(record, field), operator, literal, insensitive(field));
  };

  const predicate = parseOr();
  if (pos !== tokens.length) throw parseError(where, 'unexpected trailing input');
  return predicate;
}
