import { describe, expect, it } from 'vitest';
import { evaluatePredicate } from './evaluate';
import { predicateReferencesValue, removePredicateValue } from './references';
import type { PredicateClause, PredicateGroup, PredicateNode } from './types';

describe('predicate value references', () => {
  it.each(['equals', 'not_equals', 'in', 'not_in'] as const)('finds %s references in nested groups', (operator) => {
    const node: PredicateNode = { join: 'and', clauses: [{ join: 'or', clauses: [
      { path: 'board_id', operator, value: operator.endsWith('in') ? ['board', 'other'] : 'board' },
    ] }] };
    expect(predicateReferencesValue(node, 'board_id', 'board')).toBe(true);
    expect(predicateReferencesValue(node, 'client.id', 'board')).toBe(false);
    expect(predicateReferencesValue(node, 'board_id', 'absent')).toBe(false);
  });

  it('does not confuse empty groups or valueless conditions with references', () => {
    expect(predicateReferencesValue({ join: 'and', clauses: [] }, 'board_id', 'board')).toBe(false);
    expect(predicateReferencesValue({ path: 'board_id', operator: 'is_empty' }, 'board_id', 'board')).toBe(false);
  });
});

describe('removing a value that no longer exists', () => {
  const PATH = 'contact.group.id';
  const groups = (value: string[], operator: PredicateClause['operator'] = 'in'): PredicateClause => ({ path: PATH, operator, value });
  const client: PredicateClause = { path: 'client.id', operator: 'in', value: ['c1'] };
  const tags: PredicateClause = { path: 'contact.tags', operator: 'in', value: ['vip'] };
  const remove = (node: PredicateGroup) => removePredicateValue(node, PATH, 'gone');
  const nobody = { join: 'or', clauses: [] };
  const everybody = { join: 'and', clauses: [] };

  it('keeps the other values and unrelated clauses', () => {
    expect(remove({ join: 'or', clauses: [client, groups(['gone', 'kept'])] }))
      .toEqual({ join: 'or', clauses: [client, groups(['kept'])] });
    const untouched: PredicateGroup = { join: 'or', clauses: [client] };
    expect(remove(untouched)).toBe(untouched);
  });

  it('leaves nobody when the value was the whole audience, never everybody', () => {
    expect(remove({ join: 'or', clauses: [groups(['gone'])] })).toEqual(nobody);
    expect(remove({ join: 'and', clauses: [groups(['gone'])] })).toEqual(nobody);
  });

  it('drops an entry narrowed by tags with its base, like the audience editor does', () => {
    expect(remove({ join: 'or', clauses: [client, { join: 'and', clauses: [groups(['gone']), tags] }] }))
      .toEqual({ join: 'or', clauses: [client] });
  });

  it('treats an emptied negative test as always true', () => {
    expect(remove({ join: 'and', clauses: [client, groups(['gone'], 'not_in')] })).toEqual({ join: 'and', clauses: [client] });
    expect(remove({ join: 'or', clauses: [client, groups(['gone'], 'not_in')] })).toEqual(everybody);
  });

  it('decides exactly as before for every requester, once nobody can hold the value', () => {
    const shapes: PredicateGroup[] = [
      { join: 'or', clauses: [groups(['gone']), client] },
      { join: 'and', clauses: [client, { join: 'or', clauses: [groups(['gone', 'kept']), tags] }] },
      { join: 'and', clauses: [groups(['gone'], 'not_in'), groups(['kept'], 'not_in')] },
      { join: 'or', clauses: [{ path: PATH, operator: 'equals', value: 'gone' }, tags] },
      { join: 'and', clauses: [{ path: PATH, operator: 'not_equals', value: 'gone' }] },
    ];
    for (const shape of shapes) {
      for (const group of [null, { id: 'kept' }, { id: 'other' }]) {
        for (const contactTags of [[], ['vip']]) {
          for (const id of ['c1', 'c2']) {
            const requester = { client: { id }, contact: { group, tags: contactTags } };
            expect(evaluatePredicate(remove(shape), requester), JSON.stringify({ shape, requester }))
              .toBe(evaluatePredicate(shape, requester));
          }
        }
      }
    }
  });
});
