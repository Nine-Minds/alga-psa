'use client';

import React from 'react';
import type { ITag } from '@alga-psa/types';
import { TagFilter } from '@alga-psa/ui/components/tags/TagFilter';
import { WhereModeSwitch, useWhereSelectionLabel } from './WhereModeSwitch';
import type { WhereTagMode, WhereTagSelection } from '../lib/ticketWhereFilters';

export interface WhereIdListOption {
  id: string;
  label: string;
}

interface WhereIdListFilterProps {
  id: string;
  /** Id of the popover inside the control. */
  popoverId: string;
  label: string;
  options: WhereIdListOption[];
  selection: WhereTagSelection | null;
  onChange: (selection: WhereTagSelection | null) => void;
  /** Text for a selected id the options do not offer; without one the id itself is shown. */
  unknownLabel?: string;
}

/**
 * Toolbar control for a `where` filter over loaded records (locations, contact groups): pick rows,
 * then choose "any of" / "none of". Same popover-plus-mode shape as the tag control, so the toolbar
 * reads as one family. The predicate stores ids, never names, so a rename leaves a saved view working.
 */
export function WhereIdListFilter({ id, popoverId, label, options, selection, onChange, unknownLabel }: WhereIdListFilterProps) {
  const mode: WhereTagMode = selection?.mode ?? 'in';
  const selectionLabel = useWhereSelectionLabel();

  // TagFilter is a checkbox popover keyed on display text, so the mapping lives here and nowhere else.
  const selectedIds = selection?.ids ?? [];
  const listed = new Set(options.map((option) => option.id));
  const asTags: ITag[] = [
    ...options.map((option) => ({ tag_id: option.id, tag_text: option.label } as ITag)),
    // A saved view may carry a record this list does not offer (another client's, or a deleted
    // one). It stays listed rather than dropped, so touching the control never silently narrows
    // the filter and the operator can still clear it.
    ...selectedIds
      .filter((selectedId) => !listed.has(selectedId))
      .map((selectedId, index) => ({
        tag_id: selectedId,
        tag_text: unknownLabel ? (index === 0 ? unknownLabel : `${unknownLabel} (${index + 1})`) : selectedId,
      } as ITag)),
  ];
  const idByText = new Map(asTags.map((tag) => [tag.tag_text, tag.tag_id as string]));
  const textById = new Map(asTags.map((tag) => [tag.tag_id as string, tag.tag_text]));
  const selectedTexts = selectedIds
    .map((selectedId) => textById.get(selectedId))
    .filter((text): text is string => Boolean(text));

  const emit = (nextMode: WhereTagMode, texts: string[]) => {
    const ids = texts.map((text) => idByText.get(text)).filter((value): value is string => Boolean(value));
    onChange(ids.length > 0 ? { mode: nextMode, ids } : null);
  };

  return (
    <div id={id} className="w-full">
      <TagFilter
        id={popoverId}
        tags={asTags}
        selectedTags={selectedTexts}
        triggerLabel={label}
        triggerClassName="w-full justify-start"
        selectedLabel={selectionLabel(selection, `${label}: ${selectedTexts.length}`)}
        onToggleTag={(text: string) =>
          emit(mode, selectedTexts.includes(text) ? selectedTexts.filter((x) => x !== text) : [...selectedTexts, text])
        }
        onClearTags={() => onChange(null)}
        footerContent={<WhereModeSwitch id={id} selection={selection} onChange={onChange} />}
      />
    </div>
  );
}
