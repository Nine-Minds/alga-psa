import React, { type ReactNode } from 'react';

const LISTS = new Set<unknown>(['ul', 'ol', 'table']);

/** True when the content holds a list or a table, such as the records that a deletion affects. */
export function showsList(node: ReactNode): boolean {
  if (Array.isArray(node)) return node.some(showsList);
  if (!React.isValidElement<{ children?: ReactNode }>(node)) return false;
  return LISTS.has(node.type) || showsList(node.props.children);
}
