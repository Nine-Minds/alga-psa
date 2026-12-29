import React from 'react';
import { useTranslation } from 'react-i18next';

export type ViewSwitcherOption<T extends string> = {
  /** Unique identifier for this view. */
  value: T;
  /** Human-readable label shown on the button. */
  label: string;
  /** Optional icon component rendered before the label. */
  icon?: React.ComponentType<{ size?: number | string; style?: React.CSSProperties }>;
};

export type ViewSwitcherProps<T extends string> = {
  /** Currently active view value. */
  currentView: T;
  /** Callback fired when the user selects a different view. */
  onChange: (view: T) => void;
  /** Available view options. */
  options: ViewSwitcherOption<T>[];
  /** Inline styles for the outer container. */
  style?: React.CSSProperties;
};

/** Set on the group while it is stacked; inline styles cannot read an attribute. */
const STACKED_STYLE = { '--alga-view-switcher-width': 'min-content', '--alga-view-switcher-basis': '100%' };

/**
 * Puts the options in one row, or all under each other when the row does not fit. It always tries
 * the row first and lets the browser wrap it: if an option went to a second line, it stacks. The
 * answer does not depend on the layout before, so the switcher cannot flip back and forth.
 * Mirrors `ViewSwitcher` in packages/ui.
 */
function useStackWhenNarrow() {
  const groupRef = React.useRef<HTMLDivElement>(null);
  const widthRef = React.useRef<HTMLSpanElement>(null);
  const arrangeRef = React.useRef<() => void>(() => {});

  React.useLayoutEffect(() => {
    const group = groupRef.current;
    const ownWidth = widthRef.current;
    if (!group || !ownWidth || typeof ResizeObserver === 'undefined') return;
    let watched: 'row' | 'stack' | null = null;
    let frame = 0;

    const arrange = () => {
      for (const name of Object.keys(STACKED_STYLE)) group.style.removeProperty(name);
      const [first, ...others] = group.querySelectorAll<HTMLElement>('button');
      const stacked = others.some((option) => option.offsetTop > first.offsetTop);
      if (stacked) {
        for (const [name, value] of Object.entries(STACKED_STYLE)) group.style.setProperty(name, value);
      }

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
  React.useLayoutEffect(() => arrangeRef.current());

  return { groupRef, widthRef };
}

/**
 * Segmented button group for switching between views (e.g. list / grid). The chosen option is
 * tinted. The options stand under each other when the row does not fit.
 */
export function ViewSwitcher<T extends string>({
  currentView,
  onChange,
  options,
  style,
}: ViewSwitcherProps<T>) {
  const { t } = useTranslation('common');
  const { groupRef, widthRef } = useStackWhenNarrow();
  const containerStyle: React.CSSProperties = {
    display: 'inline-flex',
    flexWrap: 'wrap',
    position: 'relative',
    boxSizing: 'border-box',
    width: 'var(--alga-view-switcher-width, auto)',
    minWidth: 'min-content',
    maxWidth: '100%',
    overflow: 'hidden',
    border: '1px solid var(--alga-border, #d1d5db)',
    borderRadius: 'var(--alga-radius, 8px)',
    minHeight: 36,
    ...style,
  };

  return (
    <div ref={groupRef} style={containerStyle} role="group" aria-label={t('viewSwitcher.ariaLabel')}>
      {options.map((option) => (
        <ViewSwitcherButton
          key={option.value}
          option={option}
          isActive={currentView === option.value}
          onClick={() => onChange(option.value)}
        />
      ))}
      <span ref={widthRef} aria-hidden="true" style={{ position: 'absolute', top: 0, left: 0, right: 0 }} />
    </div>
  );
}

type ViewSwitcherButtonProps<T extends string> = {
  option: ViewSwitcherOption<T>;
  isActive: boolean;
  onClick: () => void;
};

function ViewSwitcherButton<T extends string>({
  option,
  isActive,
  onClick,
}: ViewSwitcherButtonProps<T>) {
  const [hovered, setHovered] = React.useState(false);
  const Icon = option.icon;

  const buttonStyle: React.CSSProperties = {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    padding: '0 12px',
    flex: '0 1 var(--alga-view-switcher-basis, auto)',
    minHeight: 34,
    whiteSpace: 'nowrap',
    border: 'none',
    borderRadius: 0,
    cursor: 'pointer',
    fontSize: 13,
    fontWeight: 500,
    fontFamily: 'inherit',
    transition: 'background-color 0.15s ease, color 0.15s ease',
    outline: 'none',
    ...(isActive
      ? {
          backgroundColor: `color-mix(in srgb, var(--alga-primary, #8a4dea) ${
            hovered ? 'var(--alga-selected-tint-hover, 26%)' : 'var(--alga-selected-tint, 18%)'
          }, transparent)`,
          color: 'var(--alga-fg, #111)',
        }
      : {
          backgroundColor: hovered
            ? 'var(--alga-primary-soft, #f0e6fd)'
            : 'transparent',
          color: hovered
            ? 'var(--alga-primary-soft-fg, #6b3dab)'
            : 'var(--alga-fg, #111)',
        }),
  };

  return (
    <button
      type="button"
      style={buttonStyle}
      onClick={onClick}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      aria-pressed={isActive}
    >
      {Icon && <Icon size={16} style={{ flexShrink: 0 }} />}
      {option.label}
    </button>
  );
}
