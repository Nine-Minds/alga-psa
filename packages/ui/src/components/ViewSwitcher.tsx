import React, { useLayoutEffect, useRef } from 'react';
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

/**
 * Shows one row if the browser can place it without wrapping, or else one stack. The group is
 * equally wide in both layouts, so the answer does not depend on the layout before and the
 * switcher cannot flip back and forth.
 */
function arrange(group: HTMLElement) {
  // Trying the row must not shorten the page: that would move a page scrolled to its end.
  const { height } = group.style;
  group.style.height = getComputedStyle(group).height;
  group.dataset.layout = 'row';
  const [first, ...others] = group.querySelectorAll<HTMLElement>('button');
  if (others.some((option) => option.offsetTop > first.offsetTop)) group.dataset.layout = 'stack';
  group.style.height = height;
}

function useRowOrStack() {
  const groupRef = useRef<HTMLDivElement>(null);
  const widthRef = useRef<HTMLSpanElement>(null);

  // Every render: a label or the number of options may have changed.
  useLayoutEffect(() => {
    if (groupRef.current) arrange(groupRef.current);
  });

  // Watches an element without height: the group's own height changes with its layout, and a
  // resize callback that resizes its target counts as a loop.
  useLayoutEffect(() => {
    if (!widthRef.current || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => {
      if (groupRef.current) arrange(groupRef.current);
    });
    observer.observe(widthRef.current);
    return () => observer.disconnect();
  }, []);

  return { groupRef, widthRef };
}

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
  const { groupRef, widthRef } = useRowOrStack();
  return (
    <div
      ref={groupRef}
      className={cn(
        'group/switcher relative flex w-fit min-w-min max-w-full flex-wrap items-stretch border border-[rgb(var(--color-border-200))] rounded-md overflow-hidden',
        // A minimum: the group is taller when its options stand under each other.
        isCompact ? 'min-h-control-xs' : 'min-h-control',
        '[&>button]:h-auto [&>button]:min-h-0',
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
            className={cn('rounded-none border-0 grow whitespace-nowrap group-data-[layout=stack]/switcher:basis-full', isActive && ACTIVE_CLASS)}
            aria-pressed={isActive}
            disabled={option.disabled}
          >
            {IconComponent && (
              <IconComponent className={isCompact ? 'h-3.5 w-3.5' : 'h-4 w-4'} />
            )}
            {option.label}
          </Button>
        );
      })}
      <span ref={widthRef} aria-hidden="true" className="absolute inset-x-0 top-0" />
    </div>
  );
};

export default ViewSwitcher;
