"use client";

import React, { useState } from 'react';
import { Tag as TagIcon } from 'lucide-react';
import { Input } from '@alga-psa/ui/components/Input';
import * as Popover from '@radix-ui/react-popover';
import { TagGrid } from './TagGrid';
import { filterTagsByText } from '../../lib/utils';
import { ITag } from '@alga-psa/types';
import { Button } from '../Button';
import { useTranslation } from '../../lib/i18n/client';

interface TagFilterProps {
  id?: string;
  tags: ITag[];
  selectedTags: string[];
  onToggleTag: (tagText: string) => void;
  onClearTags: () => void;
  onOpen?: () => void;
  placeholder?: string;
  triggerLabel?: string;
  selectedLabel?: string;
  triggerClassName?: string;
  contentClassName?: string;
  modal?: boolean;
  align?: 'start' | 'center' | 'end';
  /** Shown at the left of the popover footer once something is selected (e.g. a match-mode switch). */
  footerContent?: React.ReactNode;
  /** Renders the trigger inert (e.g. while the tag list is still loading). */
  disabled?: boolean;
}

export function TagFilter({
  id = 'tag-filter',
  tags,
  selectedTags,
  onToggleTag,
  onClearTags,
  onOpen,
  placeholder,
  triggerLabel,
  selectedLabel,
  triggerClassName = '',
  contentClassName = '',
  modal = false,
  align = 'center',
  footerContent,
  disabled = false,
}: TagFilterProps) {
  const { t } = useTranslation();
  const resolvedPlaceholder = placeholder ?? t('tagFilter.placeholder', { defaultValue: 'Filter by tags...' });
  const [isOpen, setIsOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');

  const filteredTags = filterTagsByText(tags, searchQuery);

  return (
    <Popover.Root open={isOpen && !disabled} onOpenChange={(open) => {
        setIsOpen(open);
        if (open) onOpen?.();
      }} modal={modal}>
      <Popover.Trigger asChild>
        <Button id={`${id}-trigger`} variant="outline" disabled={disabled} className={`gap-2 whitespace-nowrap ${triggerClassName}`}>
          <TagIcon className="h-4 w-4 shrink-0" />
          <span className="min-w-0 truncate">
            {selectedTags.length > 0
              ? selectedLabel ?? t('tagFilter.selectedCount', { count: selectedTags.length, defaultValue: '{{count}} selected' })
              : triggerLabel ?? t('tagFilter.filter', { defaultValue: 'Filter' })}
          </span>
        </Button>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content
          className={`w-[300px] p-card bg-[rgb(var(--color-card))] rounded-lg shadow-lg border border-[rgb(var(--color-border-200))] z-50 ${contentClassName}`}
          sideOffset={5}
          align={align}
        >
          <div className="space-y-field">
            <Input
              placeholder={resolvedPlaceholder}
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              autoFocus
            />
            <TagGrid
              tags={filteredTags}
              selectedTags={selectedTags}
              onTagSelect={onToggleTag}
            />
            {selectedTags.length > 0 && (
              <div className="pt-2 border-t border-[rgb(var(--color-border-200))] flex items-center justify-between gap-2">
                {footerContent ?? <span />}
                <Button id={`${id}-clear`} variant="ghost" size="sm" onClick={onClearTags}>
                  {t('tagFilter.clearAll', { defaultValue: 'Clear all' })}
                </Button>
              </div>
            )}
          </div>
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}