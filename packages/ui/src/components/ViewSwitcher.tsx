import React from 'react';
import { cn } from '../lib/utils';
import { Button } from './Button';

export interface ViewSwitcherOption<T extends string> {
  value: T;
  label: string;
  icon?: React.ComponentType<{ size?: number | string; className?: string }>;
  disabled?: boolean;
  id?: string;
}

// The soft tint is faint on dark grounds, so the chosen option is stronger there.
// CalendarStyleProvider restates this look for calendar toolbars; change both.
const ACTIVE_CLASS =
  'dark:bg-[rgb(var(--color-primary-500)/0.30)] dark:hover:bg-[rgb(var(--color-primary-500)/0.38)]';

interface ViewSwitcherProps<T extends string> {
  currentView: T;
  onChange: (view: T) => void;
  options: ViewSwitcherOption<T>[];
  className?: string;
  /** Height, text and icon size only; the look is the same. `sm` suits inline use inside a record body. */
  size?: 'default' | 'sm';
  'aria-label'?: string;
}

const ViewSwitcher = <T extends string>({
  currentView,
  onChange,
  options,
  className,
  size = 'default',
  'aria-label': ariaLabel,
}: ViewSwitcherProps<T>) => {
  const isCompact = size === 'sm';
  return (
    <div
      className={cn(
        'flex w-fit max-w-full flex-wrap items-stretch border border-[rgb(var(--color-border-200))] rounded-md overflow-hidden',
        // A minimum: in a narrow place the options stand under each other, so no label is cut.
        isCompact ? 'min-h-control-xs' : 'min-h-control',
        className
      )}
      role="group"
      aria-label={ariaLabel}
    >
      {options.map((option) => {
        const isActive = currentView === option.value;
        const IconComponent = option.icon;
        return (
          <Button
            key={option.value}
            id={option.id ?? `${option.value}-view-btn`}
            // Never a filled primary: it competes with the screen's real primary action.
            variant={isActive ? 'soft' : 'ghost'}
            size={isCompact ? 'xs' : 'sm'}
            onClick={() => onChange(option.value)}
            className={cn('rounded-none border-0 h-auto grow', isActive && ACTIVE_CLASS)}
            aria-pressed={isActive}
            disabled={option.disabled}
          >
            {IconComponent && (
              <IconComponent className={isCompact ? 'h-3.5 w-3.5 mr-1' : 'h-4 w-4 mr-2'} />
            )}
            {option.label}
          </Button>
        );
      })}
    </div>
  );
};

export default ViewSwitcher;