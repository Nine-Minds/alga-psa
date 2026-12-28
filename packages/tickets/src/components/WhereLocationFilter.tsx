'use client';

import React from 'react';
import { WhereIdListFilter } from './WhereIdListFilter';
import {
  locationFilterLabel,
  type WhereLocationOption,
  type WhereTagSelection,
} from '../lib/ticketWhereFilters';

// Both live in the descriptor module, so the checklist editor can label a location without pulling
// this control in; re-exported here because the toolbar imports them from the control.
export { locationFilterLabel };
export type { WhereLocationOption };

interface WhereLocationFilterProps {
  id: string;
  label: string;
  options: WhereLocationOption[];
  selection: WhereTagSelection | null;
  onChange: (selection: WhereTagSelection | null) => void;
}

/** Toolbar control for a `where` location filter. */
export function WhereLocationFilter({ options, ...props }: WhereLocationFilterProps) {
  return (
    <WhereIdListFilter
      {...props}
      popoverId={`${props.id}-locations`}
      options={options.map((option) => ({ id: option.location_id, label: locationFilterLabel(option) }))}
    />
  );
}
