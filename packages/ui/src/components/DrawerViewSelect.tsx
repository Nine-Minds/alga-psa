'use client';

import React from 'react';
import { SearchableSelect, type SelectOption } from './SearchableSelect';

export interface DrawerViewSelectProps {
  id: string;
  /** Names the list, e.g. "Client views". */
  label: string;
  views: SelectOption[];
  activeViewId: string;
  onSelectView: (viewId: string) => void;
}

/**
 * The list of views of a drawer in a phone window, which has no room for the list beside the
 * content. It stands above the content; the list itself takes `hidden sm:block`.
 */
export function DrawerViewSelect({ id, label, views, activeViewId, onSelectView }: DrawerViewSelectProps): React.ReactElement {
  return (
    <div className="sm:hidden">
      <SearchableSelect
        id={id}
        label={label}
        containerClassName="mb-0"
        options={views}
        value={activeViewId}
        onChange={(viewId) => { if (viewId !== activeViewId) onSelectView(viewId); }}
        dropdownMode="overlay"
        maxListHeight="30rem"
      />
    </div>
  );
}

export default DrawerViewSelect;
