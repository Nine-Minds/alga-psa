import { isPredicateGroup, type PredicateGroup, type PredicateLiteral, type PredicateNode } from './types';

/** References include negative comparisons: deleting a referenced value changes their meaning too. */
export function predicateReferencesValue(node: PredicateNode, path: string, value: PredicateLiteral): boolean {
  if (isPredicateGroup(node)) return node.clauses.some((child) => predicateReferencesValue(child, path, value));
  return node.path === path && (Array.isArray(node.value) ? node.value.includes(value) : node.value === value);
}

type Reduced = PredicateNode | boolean;

function reduceWithoutValue(node: PredicateNode, path: string, value: PredicateLiteral): Reduced {
  if (!isPredicateGroup(node)) {
    if (node.path !== path) return node;
    if (Array.isArray(node.value)) {
      if (!node.value.includes(value)) return node;
      const kept = node.value.filter((entry) => entry !== value);
      return kept.length ? { ...node, value: kept } : node.operator === 'not_in';
    }
    if (node.value !== value) return node;
    // `not_equals` still requires a value to be present (see SEMANTICS.md); no other scalar test can match.
    return node.operator === 'not_equals' ? { path: node.path, operator: 'is_not_empty' } : false;
  }
  const absorbing = node.join === 'or';
  const clauses: PredicateNode[] = [];
  for (const child of node.clauses) {
    const reduced = predicateReferencesValue(child, path, value) ? reduceWithoutValue(child, path, value) : child;
    if (reduced === absorbing) return absorbing;
    if (typeof reduced !== 'boolean') clauses.push(reduced);
  }
  return clauses.length ? { ...node, clauses } : !absorbing;
}

/**
 * Rewrites a predicate for a value that no longer exists, e.g. a deleted group. A positive test left
 * without values matches nobody and a negative one matches everybody, so removing a value never widens
 * a condition the way dropping the clause would. A root that matches nobody is an empty `or`.
 */
export function removePredicateValue(node: PredicateGroup, path: string, value: PredicateLiteral): PredicateGroup {
  if (!predicateReferencesValue(node, path, value)) return node;
  const reduced = reduceWithoutValue(node, path, value);
  if (typeof reduced === 'boolean') return { join: reduced ? 'and' : 'or', clauses: [] };
  return isPredicateGroup(reduced) ? reduced : { join: 'and', clauses: [reduced] };
}
