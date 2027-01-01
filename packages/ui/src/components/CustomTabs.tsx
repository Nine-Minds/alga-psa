'use client';

import React from 'react';
import * as Tabs from '@radix-ui/react-tabs';
import { AutomationProps } from '../ui-reflection/types';
import { type LucideIcon, ChevronDown } from 'lucide-react';
import { useCardOfTab } from './useTableCard';

// LEVERAGE: pattern duplicate-tabs-components — Radix-based twin of Tabs.tsx (hand-rolled) with the same default underline look but a data-driven API; ~32 vs ~21 consumers split along package-extraction lines. Consolidate to a single tabs layer.

export interface TabContent {
  id: string;
  // ReactNode (not just string) so a trigger can carry inline chrome such as a
  // count pill next to its label; existing string labels remain valid.
  label: React.ReactNode;
  content: React.ReactNode;
  icon?: LucideIcon | React.ReactNode;
  /** Hide only the tab trigger while keeping its URL-addressable content mounted. */
  hideTrigger?: boolean;
  /** Reports whether this tab holds unsaved feature drafts that closing would discard. */
  hasUnsavedChanges?: () => boolean;
  /** Called when the user confirms discarding this tab's unsaved feature drafts. */
  onDiscardUnsavedChanges?: () => void;
}

export interface TabGroup {
  title?: string;
  tabs: TabContent[];
}

export interface CustomTabsProps {
  tabs?: TabContent[];
  groups?: TabGroup[];
  defaultTab?: string;
  /**
   * Controlled value - when provided, tabs become fully controlled by parent.
   * Use with onTabChange to manage tab state externally.
   */
  value?: string;
  onTabChange?: (tabValue: string) => void;
  /**
   * Called before tab change. Return false to prevent the change.
   * Useful for confirming unsaved changes before navigating away.
   * Only works in uncontrolled mode (when value prop is not provided).
   */
  beforeTabChange?: (newTab: string, currentTab: string) => boolean;
  tabStyles?: {
    root?: string;
    list?: string;
    trigger?: string;
    activeTrigger?: string;
    content?: string;
  };
  extraContent?: React.ReactNode;
  /**
   * Optional content rendered at the START of the tab list, before the triggers
   * (e.g. a page title sharing the tab-bar row). Mirrors extraContent (end).
   */
  startContent?: React.ReactNode;
  /**
   * Optional prefix applied to tab trigger ids to satisfy unique id requirements
   */
  idPrefix?: string;
  orientation?: 'horizontal' | 'vertical';
}

export const CustomTabs = ({
  tabs,
  groups,
  defaultTab,
  value: controlledValue,
  onTabChange,
  beforeTabChange,
  tabStyles,
  extraContent,
  startContent,
  idPrefix,
  orientation = 'horizontal',
}: CustomTabsProps & AutomationProps) => {
  const renderIcon = React.useCallback((icon: TabContent['icon']) => {
    if (!icon) return null;
    if (React.isValidElement(icon)) {
      return icon;
    }
    const isComponentType =
      typeof icon === 'function' ||
      (typeof icon === 'object' && icon !== null && '$$typeof' in icon);
    if (isComponentType) {
      const Icon = icon as React.ElementType<{ className?: string }>;
      return <Icon className="h-4 w-4 shrink-0" />;
    }
    return <span className="h-4 w-4 shrink-0 flex items-center justify-center">{icon}</span>;
  }, []);

  // Use groups if provided, otherwise fall back to flat tabs
  const allTabs = React.useMemo(() => {
    if (groups && groups.length > 0) {
      return groups.flatMap(group => group.tabs);
    }
    return tabs || [];
  }, [tabs, groups]);

  // Determine if controlled or uncontrolled mode
  const isControlled = controlledValue !== undefined;

  const [internalValue, setInternalValue] = React.useState(() => {
    if (controlledValue) return controlledValue;
    if (defaultTab) return defaultTab;
    if (allTabs && allTabs.length > 0) return allTabs[0].id;
    return '';
  });

  // Use controlled value if provided, otherwise use internal state
  const value = isControlled ? controlledValue : internalValue;
  const setValue = isControlled ? undefined : setInternalValue;
  const rootRef = React.useRef<HTMLDivElement>(null);
  useCardOfTab(rootRef, value);
  const generatedId = React.useId();
  const prefix = React.useMemo(() => idPrefix || `tabs-${generatedId}`, [idPrefix, generatedId]);

  // Track expanded state for each section (default to all expanded)
  const [expandedSections, setExpandedSections] = React.useState<Record<number, boolean>>(() => {
    if (groups && groups.length > 0) {
      return groups.reduce((acc, _, index) => {
        acc[index] = true; // Default to expanded
        return acc;
      }, {} as Record<number, boolean>);
    }
    return {};
  });

  const toggleSection = React.useCallback((groupIndex: number) => {
    setExpandedSections(prev => ({
      ...prev,
      [groupIndex]: !prev[groupIndex]
    }));
  }, []);

  React.useEffect(() => {
    if (defaultTab && !isControlled) {
      setInternalValue(defaultTab);
      // Auto-expand the section containing the default tab
      if (groups && groups.length > 0) {
        groups.forEach((group, groupIndex) => {
          if (group.tabs.some(tab => tab.id === defaultTab)) {
            setExpandedSections(prev => ({
              ...prev,
              [groupIndex]: true
            }));
          }
        });
      }
    }
  }, [defaultTab, groups, isControlled]);

  // Auto-expand section when a tab within it becomes active
  React.useEffect(() => {
    if (groups && groups.length > 0 && value) {
      groups.forEach((group, groupIndex) => {
        if (group.tabs.some(tab => tab.id === value)) {
          setExpandedSections(prev => {
            if (prev[groupIndex] === false) {
              return { ...prev, [groupIndex]: true };
            }
            return prev;
          });
        }
      });
    }
  }, [value, groups]);

  const defaultRootClass = orientation === 'vertical'
    ? 'md:grid md:grid-cols-[220px_minmax(0,1fr)] gap-6'
    : '';

  const defaultListClass = orientation === 'vertical'
    ? 'flex flex-col border-r border-border/60 space-y-1 pr-4'
    : 'flex flex-wrap items-center border-b border-[rgb(var(--color-border-200))] mb-head';

  const defaultTriggerClass = orientation === 'vertical'
    ? 'w-full justify-start px-3 py-2 text-left text-sm text-muted-foreground hover:text-foreground border-l-2 border-transparent data-[state=active]:border-primary-500 data-[state=active]:text-primary-600'
    : 'px-4 py-tab-y focus:outline-none transition-colors text-[rgb(var(--color-text-600))] hover:text-[rgb(var(--color-text-900))] border-b-2 border-transparent';

  const defaultActiveTriggerClass = orientation === 'vertical'
    ? ''
    : 'data-[state=active]:text-primary-600 data-[state=active]:border-b-2 data-[state=active]:border-primary-600';

  // Render grouped tabs if groups are provided and orientation is vertical
  const renderGroupedTabs = groups && groups.length > 0 && orientation === 'vertical';

  // Early return if no tabs are available (after all hooks)
  if (allTabs.length === 0) {
    return null;
  }

  return (
    <Tabs.Root 
      ref={rootRef}
      className={`${defaultRootClass} ${tabStyles?.root || ''}`} 
      value={value}
      orientation={orientation}
      onValueChange={(newValue) => {
        // In uncontrolled mode, check beforeTabChange
        if (!isControlled && beforeTabChange && !beforeTabChange(newValue, value)) {
          return; // Prevent tab change
        }
        // In uncontrolled mode, update internal state
        if (setValue) {
          setValue(newValue);
        }
        // Always notify parent
        onTabChange?.(newValue);
      }}
    >
      <Tabs.List className={`${defaultListClass} ${tabStyles?.list || ''}`}>
        {startContent}
        {renderGroupedTabs ? (
          groups.map((group, groupIndex) => {
            const isExpanded = expandedSections[groupIndex] !== false; // Default to true
            return (
              <div key={groupIndex} className="space-y-1">
                {group.title && (
                  <button
                    type="button"
                    onClick={() => toggleSection(groupIndex)}
                    className="w-full px-3 pt-4 pb-2 first:pt-0 flex items-center gap-2 group transition-opacity"
                  >
                    <ChevronDown
                      className={`h-3 w-3 text-primary-600 transition-all duration-200 ${isExpanded ? '' : '-rotate-90'}`}
                    />
                    <p className="text-xs font-semibold uppercase tracking-wide text-primary-600 transition-colors duration-200">
                      {group.title}
                    </p>
                  </button>
                )}
                {isExpanded && group.tabs.filter((tab) => !tab.hideTrigger).map((tab, tabIndex): React.JSX.Element => {
                  const IconComponent = tab.icon;
                  const hasIcon = !!IconComponent;
                  const iconClassName = hasIcon ? 'flex items-center gap-2' : '';
                  const globalIndex = groups.slice(0, groupIndex).reduce((acc, g) => acc + g.tabs.length, 0) + tabIndex;
                  return (
                    <Tabs.Trigger
                      key={tab.id}
                      id={`${prefix}-trigger-${globalIndex}`}
                      className={`${defaultTriggerClass} ${iconClassName} ml-4 ${tabStyles?.trigger || ''} ${tabStyles?.activeTrigger || defaultActiveTriggerClass}`}
                      value={tab.id}
                    >
                      {renderIcon(IconComponent)}
                      {tab.label}
                    </Tabs.Trigger>
                  );
                })}
              </div>
            );
          })
        ) : (
          allTabs.filter((tab) => !tab.hideTrigger).map((tab, index): React.JSX.Element => {
            const IconComponent = tab.icon;
            const hasIcon = !!IconComponent;
            const iconClassName = hasIcon 
              ? (orientation === 'vertical' ? 'flex items-center gap-2' : 'flex items-center gap-1.5')
              : '';
            return (
              <Tabs.Trigger
                key={tab.id}
                id={`${prefix}-trigger-${index}`}
                className={`${defaultTriggerClass} ${iconClassName} ${tabStyles?.trigger || ''} ${tabStyles?.activeTrigger || defaultActiveTriggerClass}`}
                value={tab.id}
              >
                {renderIcon(IconComponent)}
                {tab.label}
              </Tabs.Trigger>
            );
          })
        )}
        {extraContent}
      </Tabs.List>
      {allTabs.map((tab, index): React.JSX.Element => (
        <Tabs.Content 
          key={tab.id}
          id={`${prefix}-content-${index}`}
          value={tab.id} 
          className={`focus:outline-none ${tabStyles?.content || ''}`}
        >
          {tab.content}
        </Tabs.Content>
      ))}
    </Tabs.Root>
  );
};

export default CustomTabs;
