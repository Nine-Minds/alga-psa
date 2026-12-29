import { describe, expect, it } from 'vitest';
import {
  choiceParam,
  dateParam,
  flagParam,
  pickListAddress,
  readListAddress,
  textListParam,
  textParam,
  writeListAddress,
  type ListState,
} from './listAddress';

const params = {
  status: choiceParam(['all', 'active', 'inactive']),
  since: dateParam,
  number: textParam,
  tags: textListParam,
};
type Values = { status: 'all' | 'active' | 'inactive'; since: string; number: string; tags: string[] };
const baseline: ListState<Values> = {
  search: '',
  values: { status: 'active', since: '', number: '', tags: [] },
  sort: { by: 'name', direction: 'asc' },
  page: 1,
  pageSize: 25,
};
const read = (address: string, base = baseline) => readListAddress(new URLSearchParams(address), params, base);
const write = (state: ListState<Values>, address = '', base = baseline) =>
  writeListAddress(new URLSearchParams(address), params, state, base).toString();

describe('list address', () => {
  it('is empty while the list is as it opened', () => {
    expect(write(baseline)).toBe('');
    expect(read('')).toEqual(baseline);
  });

  it('holds what changed, and gives the same state back', () => {
    const state: ListState<Values> = {
      search: 'a & b',
      values: { status: 'all', since: '2026-02-03', number: '1002', tags: ['vip', 'new york'] },
      sort: { by: 'name', direction: 'desc' },
      page: 3,
      pageSize: 50,
    };
    expect(read(write(state))).toEqual(state);
  });

  it('leaves parameters alone that are not its own', () => {
    expect(write({ ...baseline, page: 2 }, 'tab=keys&status=all')).toBe('tab=keys&page=2');
    expect(pickListAddress(new URLSearchParams('tab=keys&status=all&page=2'), params)).toBe('status=all&page=2');
  });

  it('ignores a value it does not accept', () => {
    expect(read('status=gone&since=2026-02-31&page=-1&pageSize=x')).toEqual(baseline);
  });

  it('can say "none" where the list opens with a value', () => {
    const view = { ...baseline, values: { ...baseline.values, since: '2026-01-01', tags: ['vip'] } };
    const cleared = write(baseline, '', view);
    expect(cleared).toBe('since=&tags=');
    expect(read(cleared, view)).toEqual(baseline);
  });

  it('reads and writes a switch, also one that the list opens with', () => {
    expect([['1'], ['0'], ['yes']].map(flagParam.parse)).toEqual([true, false, undefined]);
    const switches = { archived: flagParam };
    const on = { search: '', values: { archived: true }, page: 1, pageSize: 10 };
    const off = { ...on, values: { archived: false } };
    expect(writeListAddress(new URLSearchParams(), switches, on, off).toString()).toBe('archived=1');
    expect(writeListAddress(new URLSearchParams(), switches, off, on).toString()).toBe('archived=0');
  });

  it('leaves the search parameter alone for a list without search', () => {
    const options = { search: false };
    const next = writeListAddress(new URLSearchParams('search=lan&page=4'), params, { ...baseline, page: 2 }, baseline, options);
    expect(next.toString()).toBe('search=lan&page=2');
    expect(readListAddress(next, params, baseline, options)).toMatchObject({ search: '', page: 2 });
  });

  it('keeps two lists on one page apart, and a page size that is kept elsewhere out', () => {
    const options = { prefix: 'jobs_', pageSize: false };
    const next = writeListAddress(new URLSearchParams('page=4'), params, { ...baseline, page: 2, pageSize: 50 }, baseline, options);
    expect(next.toString()).toBe('page=4&jobs_page=2');
    expect(readListAddress(next, params, baseline, options)).toMatchObject({ page: 2, pageSize: 25 });
  });

  it('writes the search to the parameter its links already have', () => {
    const options = { prefix: 'jobs_', searchKey: 'clientName' };
    const next = writeListAddress(new URLSearchParams('clientName=Old'), params, { ...baseline, search: 'Acme', page: 2 }, baseline, options);
    expect(next.toString()).toBe('clientName=Acme&jobs_page=2');
    expect(readListAddress(next, params, baseline, options)).toMatchObject({ search: 'Acme', page: 2 });
  });
});
