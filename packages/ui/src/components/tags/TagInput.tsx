'use client';

import React, { useState, useEffect, useRef, useLayoutEffect, useMemo } from 'react';
import { createPortal } from 'react-dom';
import { Plus } from 'lucide-react';
import { generateEntityColor, adaptColorsForDarkMode } from '../../lib/colorUtils';
import { useTheme } from 'next-themes';
// import { useAutomationIdAndRegister } from '@alga-psa/ui/ui-reflection/useAutomationIdAndRegister';
// import { ReflectionContainer } from '@alga-psa/ui/ui-reflection/ReflectionContainer';
// import { ButtonComponent, FormFieldComponent } from '@alga-psa/ui/ui-reflection/types';
import { Input } from '@alga-psa/ui/components/Input';
import { Button } from '@alga-psa/ui/components/Button';
import { ITag } from '@alga-psa/types';
import { tagInputSizeConfig, type TagSize } from './tagSizeConfig';
import { useTranslation } from '../../lib/i18n/client';

interface TagInputProps {
  id?: string;
  existingTags: ITag[];
  currentTags?: ITag[];
  onOpen?: () => void;
  onAddTag: (tagText: string) => Promise<void>;
  className?: string;
  placeholder?: string;
  size?: TagSize;
  /** False for a caller who may apply existing tags only: typed text that names no existing tag is not offered as a new one. */
  allowCreate?: boolean;
}

export const TagInput: React.FC<TagInputProps> = ({
  id = 'tag-input',
  existingTags,
  currentTags = [],
  onAddTag,
  onOpen,
  className = '',
  placeholder,
  size = 'md',
  allowCreate = true
}) => {
  const { t } = useTranslation('common');
  const { resolvedTheme } = useTheme();
  const [mounted, setMounted] = useState(false);
  useEffect(() => { setMounted(true); }, []);
  const isDark = mounted && resolvedTheme === 'dark';
  const sizeConfig = tagInputSizeConfig[size];
  const [isEditing, setIsEditing] = useState(false);
  const [inputValue, setInputValue] = useState('');
  const [suggestions, setSuggestions] = useState<ITag[]>([]);
  const [isSaving, setIsSaving] = useState(false);
  const [dropdownPosition, setDropdownPosition] = useState({ top: 0, left: 0, width: 0 });
  const inputRef = useRef<HTMLInputElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const dropdownRef = useRef<HTMLDivElement>(null);

  // Memoize current tag texts to prevent infinite loops
  const currentTagTexts = useMemo(() => {
    return currentTags.map(tag => tag.tag_text.toLowerCase());
  }, [currentTags]);

  useEffect(() => {
    if (inputValue.trim()) {
      // Filter existing tags that:
      // 1. Include the input value
      // 2. Are not already on the current entity
      const filtered = existingTags.filter(tag =>
        tag && tag.tag_text && tag.tag_text.toLowerCase().includes(inputValue.toLowerCase()) &&
        !currentTagTexts.includes(tag.tag_text.toLowerCase())
      );

      // Remove duplicates by tag_text (case-insensitive)
      const uniqueSuggestions = filtered.reduce((acc: ITag[], current) => {
        const exists = acc.find(tag => tag.tag_text.toLowerCase() === current.tag_text.toLowerCase());
        if (!exists) {
          acc.push(current);
        }
        return acc;
      }, []);

      setSuggestions(uniqueSuggestions);
    } else {
      setSuggestions([]);
    }
  }, [inputValue, existingTags, currentTagTexts]);

  // Update dropdown position when suggestions change or input is focused
  useLayoutEffect(() => {
    if (suggestions.length > 0 && inputValue.trim() && containerRef.current && isEditing) {
      const rect = containerRef.current.getBoundingClientRect();
      // Position dropdown below the input form
      setDropdownPosition({
        top: rect.bottom + 2,
        left: rect.left,
        width: Math.max(rect.width, 200) // Ensure minimum width for suggestions
      });
    }
  }, [suggestions, inputValue, isEditing]);

  useEffect(() => {
    const handleClickOutside = (event: MouseEvent) => {
      // Check if click is outside the container
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
        // Also check if the dropdown exists and if click is outside it
        if (!dropdownRef.current || !dropdownRef.current.contains(event.target as Node)) {
          console.log('Click outside detected, canceling edit');
          cancelEdit();
        }
      }
    };

    if (isEditing) {
      // Use a slight delay to prevent immediate closure
      setTimeout(() => {
        document.addEventListener('mousedown', handleClickOutside);
      }, 100);
    }

    return () => {
      document.removeEventListener('mousedown', handleClickOutside);
    };
  }, [isEditing]);

  const namesExistingTag = (text: string) =>
    existingTags.some((tag) => tag.tag_text.toLowerCase() === text.trim().toLowerCase());
  const canSubmit = allowCreate || namesExistingTag(inputValue);

  const handleSave = async (tagText: string = inputValue.trim()) => {
    console.log('TagInput handleSave called with:', tagText);
    if (!allowCreate && !namesExistingTag(tagText)) return;
    if (tagText && !isSaving) {
      setIsSaving(true);
      try {
        await onAddTag(tagText);
        setInputValue('');
        setIsEditing(false);
        setSuggestions([]);
      } catch (error) {
        console.error('Error adding tag:', error);
      } finally {
        setIsSaving(false);
      }
    }
  };

  const cancelEdit = () => {
    setIsEditing(false);
    setInputValue('');
    setSuggestions([]);
  };

  const handleKeyPress = async (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Enter' && inputValue.trim()) {
      event.preventDefault();
      await handleSave();
    } else if (event.key === 'Escape') {
      event.preventDefault();
      cancelEdit();
    }
  };

  const [buttonPosition, setButtonPosition] = useState({ top: 0, left: 0 });
  const buttonRef = useRef<HTMLButtonElement>(null);

  // Update button position when editing starts
  useLayoutEffect(() => {
    if (isEditing && buttonRef.current) {
      const rect = buttonRef.current.getBoundingClientRect();
      // The button can stand at the right end of a card; the form still opens inside the window.
      const formWidth = containerRef.current?.offsetWidth ?? 0;
      setButtonPosition({
        top: rect.top,
        left: Math.max(8, Math.min(rect.left, window.innerWidth - formWidth - 8))
      });
    }
  }, [isEditing]);

  return (
    <>
      <div className="inline-flex items-center">
        <Button
          ref={buttonRef}
          id="tag-add-button"
          type="button"
          onClick={() => {
            setIsEditing(true);
            onOpen?.();
          }}
          className={`text-gray-500 hover:text-gray-700 ${sizeConfig.buttonClass}`}
          variant="icon"
          size="icon-bare"
          style={{ visibility: isEditing ? 'hidden' : 'visible' }}
        >
          <Plus size={sizeConfig.iconSize} />
        </Button>
      </div>

      {/* Render input form using a portal when editing */}
      {isEditing && typeof document !== 'undefined' &&
        createPortal(
          <div
            ref={containerRef}
            className="fixed z-[100001] flex items-center"
            style={{
              top: `${buttonPosition.top}px`,
              left: `${buttonPosition.left}px`
            }}
          >
            <div className={`flex shadow-md rounded-md bg-[rgb(var(--color-card))] border border-[rgb(var(--color-border-200))] ${size === 'sm' ? 'shadow-sm' : ''}`}>
              <Input
                ref={inputRef}
                type="text"
                value={inputValue}
                onChange={(e) => setInputValue(e.target.value)}
                onKeyDown={handleKeyPress}
                className={`rounded-l-md focus:ring-offset-0 focus:z-10 border-0 ${sizeConfig.inputClass}`}
                placeholder={placeholder ?? t(allowCreate ? 'tags.fields.newTag.placeholder' : 'tags.fields.existingTag.placeholder')}
                autoFocus
                autoComplete="off"
                containerClassName="m-0"
              />
              <Button
                id="tag-save-button"
                type="button"
                onClick={() => handleSave()}
                disabled={isSaving || !inputValue.trim() || !canSubmit}
                className={`rounded-r-md font-medium border-0 whitespace-nowrap ${sizeConfig.saveClass}`}
                variant={isSaving || !inputValue.trim() || !canSubmit ? "outline" : "default"}
                size={size === 'sm' ? "xs" : "sm"}
              >
                {isSaving ? t('tags.actions.saving') : t('actions.save')}
              </Button>
            </div>
          </div>,
          document.body
        )
      }
      
      {/* Render suggestions dropdown using a portal to avoid table event interference */}
      {suggestions.length > 0 && inputValue.trim() && isEditing && typeof document !== 'undefined' &&
        createPortal(
          <div 
            ref={dropdownRef}
            className="fixed z-[100000] bg-[rgb(var(--color-card))] border border-[rgb(var(--color-border-200))] rounded-md shadow-lg"
            style={{ 
              top: `${dropdownPosition.top}px`,
              left: `${dropdownPosition.left}px`,
              minWidth: '200px',
              maxHeight: '200px',
              overflowY: 'auto',
              pointerEvents: 'auto'
            }}
            onClick={(e) => {
              e.preventDefault();
              e.stopPropagation();
            }}
            onMouseDown={(e) => {
              e.preventDefault();
              e.stopPropagation();
            }}
          >
            {suggestions.map((suggestion, index): React.JSX.Element => {
              const rawColors = generateEntityColor(suggestion);
              const colors = isDark ? adaptColorsForDarkMode(rawColors) : rawColors;
              return (
                <button
                  key={index}
                  type="button"
                  className="w-full text-left px-3 py-2 text-sm hover:bg-[rgb(var(--color-primary-500)/0.08)] flex items-center border-b border-[rgb(var(--color-border-100))] last:border-b-0 transition-colors"
                  onClick={(e) => {
                    console.log('Tag suggestion clicked:', suggestion.tag_text);
                    e.preventDefault();
                    e.stopPropagation();
                  }}
                  onMouseDown={(e) => {
                    console.log('Tag suggestion mousedown:', suggestion.tag_text);
                    e.preventDefault();
                    e.stopPropagation();
                    // Handle the save on mousedown to prevent click outside from firing
                    handleSave(suggestion.tag_text);
                  }}
                >
                  <span
                    className="inline-flex items-center px-2 py-1 rounded-full text-xs font-semibold"
                    style={{
                      backgroundColor: colors.background,
                      color: colors.text
                    }}
                  >
                    {suggestion.tag_text}
                  </span>
                </button>
              );
            })}
          </div>,
          document.body
        )
      }
    </>
  );
};
