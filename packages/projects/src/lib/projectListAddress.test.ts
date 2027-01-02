import { describe, expect, it } from 'vitest';
import { readListAddress, writeListAddress, type ListState } from '@alga-psa/ui/lib/listAddress';
import {
  DEFAULT_PROJECT_VIEW_FILTERS,
  meetsDeadline,
  NO_DEADLINE,
  PROJECT_LIST_ADDRESS,
  PROJECT_LIST_PARAMS,
  projectListValues,
  toProjectViewFilters,
  type ProjectListValues,
} from './projectListAddress';

const baseline: ListState<ProjectListValues> = { search: '', values: projectListValues(DEFAULT_PROJECT_VIEW_FILTERS), page: 1, pageSize: 10 };
const read = (address: string) => readListAddress(new URLSearchParams(address), PROJECT_LIST_PARAMS, baseline, PROJECT_LIST_ADDRESS);

describe('the address of the project list', () => {
  it('still reads the links from before the shared list controller', () => {
    const state = read(`searchQuery=router&status=all&projectStatus=status-1&clientId=c&contactId=p&managerId=m&page=2&pageSize=25`
      + `&tags=${encodeURIComponent([encodeURIComponent('on site'), encodeURIComponent('a,b')].join(','))}`
      + '&deadlineType=between&deadlineDate=2026-01-01&deadlineEndDate=2026-02-01');
    expect(state).toMatchObject({ search: 'router', page: 2, pageSize: 25 });
    expect(state.values).toEqual({
      status: 'all', projectStatus: 'status-1', clientId: 'c', contactId: 'p', managerId: 'm', tags: ['on site', 'a,b'],
      deadline: { type: 'between', date: '2026-01-01', endDate: '2026-02-01' },
    });
  });

  it('writes what differs from the defaults and reads the same back', () => {
    const state = { ...baseline, values: { ...baseline.values, tags: ['a,b'], deadline: { type: 'before' as const, date: '2026-01-01', endDate: '' } } };
    const address = writeListAddress(new URLSearchParams(), PROJECT_LIST_PARAMS, state, baseline, PROJECT_LIST_ADDRESS);
    expect(Array.from(address.keys())).toEqual(['deadline', 'deadline', 'tags']);
    expect(read(address.toString()).values).toEqual(state.values);
    expect(read('deadline=before').values.deadline).toEqual(NO_DEADLINE);
  });

  it('gives a saved view the filters it had, and takes them back', () => {
    const filters = { status: 'all' as const, projectStatus: 'all', managerId: 'm', tagIds: ['a0000000-0000-4000-8000-000000000001'], deadlineType: 'on' as const, deadlineDate: '2026-01-01' };
    expect(toProjectViewFilters(projectListValues(filters))).toEqual({
      ...filters, clientId: undefined, contactId: undefined, deadlineEndDate: undefined,
    });
  });
});

describe('tags in a saved view', () => {
  const id = 'a0000000-0000-4000-8000-000000000001';
  const known = [{ tag_id: id, tag_text: 'on site', tagged_id: '', tagged_type: 'project' as const }];

  it('are stored by id, also when an older link gave the text', () => {
    const values = { ...baseline.values, tags: ['on site', id, 'no such tag'] };
    expect(toProjectViewFilters(values, known).tagIds).toEqual([id]);
  });
});

describe('meetsDeadline', () => {
  const day = (value: string) => `${value}T00:00:00.000Z`;

  it('compares days', () => {
    expect(meetsDeadline(null, NO_DEADLINE)).toBe(true);
    expect(meetsDeadline(null, { type: 'before', date: '2026-01-05', endDate: '' })).toBe(false);
    expect(meetsDeadline(day('2026-01-04'), { type: 'before', date: '2026-01-05', endDate: '' })).toBe(true);
    expect(meetsDeadline(day('2026-01-05'), { type: 'after', date: '2026-01-05', endDate: '' })).toBe(false);
    expect(meetsDeadline(day('2026-01-05'), { type: 'on', date: '2026-01-05', endDate: '' })).toBe(true);
    expect(meetsDeadline(day('2026-02-01'), { type: 'between', date: '2026-01-05', endDate: '2026-02-01' })).toBe(true);
    expect(meetsDeadline(day('2026-03-01'), { type: 'between', date: '2026-01-05', endDate: '' })).toBe(true);
  });
});
