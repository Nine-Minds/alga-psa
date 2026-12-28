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
 * Puts the options in one row, or all under each other when the row does not fit. It always tries
 * the row first and lets the browser wrap it: if an option went to a second line, it stacks. The
 * answer does not depend on the layout before, so the switcher cannot flip back and forth.
 */
function useStackWhenNarrow() {
  const groupRef = useRef<HTMLDivElement>(null);
  const widthRef = useRef<HTMLSpanElement>(null);
  const arrangeRef = useRef<() => void>(() => {});

  useLayoutEffect(() => {
    const group = groupRef.current;
    const ownWidth = widthRef.current;
    if (!group || !ownWidth || typeof ResizeObserver === 'undefined') return;
    let watched: 'row' | 'stack' | null = null;
    let frame = 0;

    const arrange = () => {
      group.removeAttribute('data-stacked');
      const [first, ...others] = group.querySelectorAll<HTMLElement>('button');
      const stacked = others.some((option) => option.offsetTop > first.offsetTop);
      group.toggleAttribute('data-stacked', stacked);

      const layout = stacked ? 'stack' : 'row';
      if (watched === layout) return;
      watched = layout;
      cancelAnimationFrame(frame);
      if (stacked) {
        ownObserver.disconnect();
        // In the next frame: a new target inside a resize callback counts as a resize loop.
        frame = requestAnimationFrame(() => {
          for (let el = group.parentElement; el; el = el.parentElement) placeObserver.observe(el);
        });
      } else {
        placeObserver.disconnect();
        ownObserver.observe(ownWidth);
      }
    };

    // A row gets narrower with its place: react before paint.
    const ownObserver = new ResizeObserver(arrange);
    // A stack keeps its width when its place grows: watch the elements around it.
    const placeObserver = new ResizeObserver(() => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(arrange);
    });

    arrangeRef.current = arrange;
    return () => {
      cancelAnimationFrame(frame);
      ownObserver.disconnect();
      placeObserver.disconnect();
    };
  }, []);

  // Every render: a label, or something beside the switcher, may have changed.
  useLayoutEffect(() => arrangeRef.current());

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
  const { groupRef, widthRef } = useStackWhenNarrow();
  return (
    <div
      ref={groupRef}
      className={cn(
        'group/switcher relative flex w-fit min-w-min max-w-full data-[stacked]:w-min flex-wrap items-stretch border border-[rgb(var(--color-border-200))] rounded-md overflow-hidden',
        // A minimum: the group is taller when its options stand under each other.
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
            className={cn('rounded-none border-0 h-auto grow whitespace-nowrap group-data-[stacked]/switcher:basis-full', isActive && ACTIVE_CLASS)}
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
      <span ref={widthRef} aria-hidden="true" className="absolute inset-x-0 top-0" />
    </div>
  );
};

export default ViewSwitcher;
