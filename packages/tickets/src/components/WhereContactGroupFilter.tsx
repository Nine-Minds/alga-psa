'use client';

import React from 'react';
import { WhereIdListFilter } from './WhereIdListFilter';
import {
  contactGroupFilterLabel,
  type WhereContactGroupOption,
  type WhereTagSelection,
} from '../lib/ticketWhereFilters';

interface WhereContactGroupFilterProps {
  id: string;
  label: string;
  options: WhereContactGroupOption[];
  selection: WhereTagSelection | null;
  onChange: (selection: WhereTagSelection | null) => void;
  unknownLabel: string;
}

/** Toolbar control for the `where` contact group filter. */
export function WhereContactGroupFilter({ options, ...props }: WhereContactGroupFilterProps) {
  return (
    <WhereIdListFilter
      {...props}
      popoverId={`${props.id}-groups`}
      options={options.map((option) => ({ id: option.group_id, label: contactGroupFilterLabel(option) }))}
    />
  );
}
