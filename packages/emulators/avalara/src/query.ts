import { AVATAX_MAX_PAGE_SIZE, AvataxWireError, type Json } from './core';

const unsupported = (what: string) => new AvataxWireError(501, 'NotImplemented', `${what} is not implemented by the emulator.`);

const OPERATORS: Record<string, (actual: string, wanted: string) => boolean> = {
  eq: (actual, wanted) => actual === wanted,
  ne: (actual, wanted) => actual !== wanted,
  contains: (actual, wanted) => actual.includes(wanted),
  startswith: (actual, wanted) => actual.startsWith(wanted),
  endswith: (actual, wanted) => actual.endsWith(wanted),
};

/** `field op value` joined with `and`; quotes around the value are optional. */
function predicate(filter: string): (row: Json) => boolean {
  const terms = filter.split(/\s+and\s+/i).map((term) => {
    const match = /^\s*(\w+)\s+(\w+)\s+(?:'((?:[^']|'')*)'|"([^"]*)"|(\S+))\s*$/.exec(term);
    const compare = match && OPERATORS[match[2].toLowerCase()];
    if (!match || !compare) throw unsupported(`The filter "${filter}"`);
    const wanted = (match[3]?.replace(/''/g, "'") ?? match[4] ?? match[5]).toLowerCase();
    return (row: Json) => {
      const key = Object.keys(row).find((name) => name.toLowerCase() === match[1].toLowerCase());
      if (!key) throw new AvataxWireError(400, 'InvalidQueryField', `The field ${match[1]} cannot be used in a filter.`, match[1]);
      return compare(String(row[key]).toLowerCase(), wanted);
    };
  });
  return (row) => terms.every((term) => term(row));
}

/** A FetchResult: `@recordsetCount`, `value` and, when more is left, `@nextLink`. */
export function fetchResult(rows: Json[], query: Record<string, unknown>, url: URL): Json {
  if (query.$orderBy) throw unsupported('$orderBy');
  const filter = typeof query.$filter === 'string' && query.$filter.trim() ? predicate(query.$filter) : () => true;
  const number = (name: string, fallback: number) => {
    if (query[name] === undefined) return fallback;
    const value = Number(query[name]);
    if (!Number.isInteger(value) || value < 0) throw new AvataxWireError(400, 'ValueRequiredError', `${name} must be a whole number.`, name);
    return value;
  };
  const skip = number('$skip', 0);
  const top = Math.min(number('$top', AVATAX_MAX_PAGE_SIZE), AVATAX_MAX_PAGE_SIZE);
  const matches = rows.filter(filter);
  const value = matches.slice(skip, skip + top);
  const result: Json = { '@recordsetCount': matches.length, value };
  if (value.length > 0 && skip + value.length < matches.length) {
    url.searchParams.set('$skip', String(skip + value.length));
    result['@nextLink'] = url.toString();
  }
  return result;
}
