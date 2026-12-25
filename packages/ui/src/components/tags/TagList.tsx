'use client';

import React from 'react';
import { X, ChevronDown } from 'lucide-react';
import { Badge } from '@alga-psa/ui/components/Badge';
import { generateEntityColor, adaptColorsForDarkMode } from '../../lib/colorUtils';
import { ITag } from '@alga-psa/types';
import { Tooltip } from '../Tooltip';
import { TagEditForm } from './TagEditForm';
import type { TagSize } from './tagSizeConfig';
import { useTheme } from 'next-themes';
import { useTranslation } from '../../lib/i18n/client';

interface TagListProps {
  tags: ITag[];
  onRemoveTag?: (tagId: string) => Promise<void>;
  allowColorEdit?: boolean;
  allowTextEdit?: boolean;
  allowDeleteAll?: boolean;
  maxDisplay?: number;
  onTagUpdate?: (tagId: string, updates: { text?: string; backgroundColor?: string | null; textColor?: string | null }) => Promise<void>;
  onDeleteAll?: (tagText: string, taggedType: string) => Promise<void>;
  size?: TagSize;
  /** Display the tags only: no edit trigger and no remove control. */
  readOnly?: boolean;
}

// Size configurations for tags
const tagSizeConfig = {
  sm: { padding: '1px 4px', fontSize: '0.65rem', maxWidth: '100px', gap: 'gap-0.5', iconSize: 8, xSize: 10, editPadding: 'px-1 py-0.5', marginRight: '2px' },
  md: { padding: '2px 6px', fontSize: '0.75rem', maxWidth: '150px', gap: 'gap-1', iconSize: 10, xSize: 12, editPadding: 'px-2 py-1', marginRight: '4px' },
  lg: { padding: '3px 8px', fontSize: '0.875rem', maxWidth: '180px', gap: 'gap-1.5', iconSize: 12, xSize: 14, editPadding: 'px-2 py-1', marginRight: '4px' },
};

// Shows the full tag name on hover, but only when the chip cuts it off.
const TagLabel = ({ text }: { text: string }) => {
  const labelRef = React.useRef<HTMLSpanElement>(null);
  const [open, setOpen] = React.useState(false);

  const handleOpenChange = (next: boolean) => {
    const label = labelRef.current;
    setOpen(next && !!label && label.scrollWidth > label.clientWidth);
  };

  return (
    <Tooltip content={text} open={open} onOpenChange={handleOpenChange}>
      <span
        ref={labelRef}
        style={{
          overflow: 'hidden',
          textOverflow: 'ellipsis',
          whiteSpace: 'nowrap',
        }}
      >
        {text}
      </span>
    </Tooltip>
  );
};

export const TagList: React.FC<TagListProps> = ({
  tags,
  onRemoveTag,
  allowColorEdit = true,
  allowTextEdit = true,
  allowDeleteAll = true,
  maxDisplay,
  onTagUpdate,
  onDeleteAll: onDeleteAllProp,
  size = 'md',
  readOnly = false
}) => {
  const { t } = useTranslation('common');
  const { resolvedTheme } = useTheme();
  const [mounted, setMounted] = React.useState(false);
  React.useEffect(() => { setMounted(true); }, []);
  const isDark = mounted && resolvedTheme === 'dark';
  const sizeConfig = tagSizeConfig[size];
  const displayTags = maxDisplay && tags.length > maxDisplay
    ? tags.slice(0, maxDisplay)
    : tags;
  const remainingCount = maxDisplay && tags.length > maxDisplay
    ? tags.length - maxDisplay
    : 0;

  const handleTagUpdate = async (tagId: string, updates: { text?: string; backgroundColor?: string | null; textColor?: string | null }) => {
    // Use passed handler - this component is now a pure UI component
    // Tag context operations should be handled by the parent (e.g., TagManager from @alga-psa/tags)
    if (onTagUpdate) {
      await onTagUpdate(tagId, updates);
    }
  };

  const handleDeleteAll = async (tagText: string, taggedType: string) => {
    // Use passed handler - this component is now a pure UI component
    if (onDeleteAllProp) {
      await onDeleteAllProp(tagText, taggedType);
    }
  };

  return (
    <div className={`flex flex-wrap ${sizeConfig.gap}`}>
      {displayTags.map((tag): React.JSX.Element => {
        const rawColors = generateEntityColor(tag);
        const colors = isDark ? adaptColorsForDarkMode(rawColors) : rawColors;

        return (
          <span
            key={tag.tag_id}
            style={{
              backgroundColor: colors.background,
              color: colors.text,
              padding: sizeConfig.padding,
              borderRadius: '9999px',
              fontSize: sizeConfig.fontSize,
              fontWeight: '600',
              display: 'inline-flex',
              alignItems: 'center',
              position: 'relative',
              maxWidth: sizeConfig.maxWidth,
            }}
          >
            {!readOnly && <TagEditForm
              tag={tag}
              onSave={handleTagUpdate}
              onDeleteAll={allowDeleteAll ? handleDeleteAll : undefined}
              allowTextEdit={allowTextEdit}
              allowColorEdit={allowColorEdit}
              triggerTooltip={t('tags.editTitle', 'Edit tag')}
              trigger={
                <button
                  type="button"
                  aria-label={t('tags.editTitle', 'Edit tag')}
                  className={`inline-flex items-center justify-center h-full hover:opacity-70 transition-opacity flex-shrink-0 ${sizeConfig.editPadding}`}
                  style={{
                    borderRight: `1px dotted ${colors.text}`,
                    marginRight: sizeConfig.marginRight,
                  }}
                >
                  <ChevronDown size={sizeConfig.iconSize} />
                </button>
              }
            />}
            <TagLabel text={tag.tag_text} />
            {onRemoveTag && !readOnly && (
              <Tooltip content={t('actions.removeTag', 'Remove tag')}>
                <button
                  type="button"
                  onClick={() => void onRemoveTag(tag.tag_id)}
                  // A cancelled confirmation returns focus here; keep that from reopening the tooltip.
                  onFocus={(e) => e.preventDefault()}
                  className={`text-red-500 hover:text-red-700 flex-shrink-0 ${size === 'sm' ? 'ml-0.5' : 'ml-1'}`}
                  aria-label={t('actions.removeTag', 'Remove tag')}
                >
                  <X size={sizeConfig.xSize} />
                </button>
              </Tooltip>
            )}
          </span>
        );
      })}
      {remainingCount > 0 && (
        <span
          style={{
            backgroundColor: isDark ? '#1e293b' : '#e5e7eb',
            color: isDark ? '#94a3b8' : '#6b7280',
            padding: sizeConfig.padding,
            borderRadius: '9999px',
            fontSize: sizeConfig.fontSize,
            fontWeight: '600',
            display: 'inline-flex',
            alignItems: 'center',
          }}
        >
          {t('tags.moreCount', '+{{count}} more', { count: remainingCount })}
        </span>
      )}
    </div>
  );
};
