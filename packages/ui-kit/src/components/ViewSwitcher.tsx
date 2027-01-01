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

/** Set on the group for the stack; inline styles cannot read an attribute. */
const OPTION_BASIS = '--alga-view-switcher-basis';

/**
 * Shows one row if the browser can place it without wrapping, or else one stack. The group is
 * equally wide in both layouts, so the answer does not depend on the layout before and the
 * switcher cannot flip back and forth. Mirrors `ViewSwitcher` in packages/ui.
 */
function arrange(group: HTMLElement) {
  // Trying the row must not shorten the page: that would move a page scrolled to its end.
  const { height } = group.style;
  group.style.height = getComputedStyle(group).height;
  group.style.removeProperty(OPTION_BASIS);
  const [first, ...others] = group.querySelectorAll<HTMLElement>('button');
  const stacked = others.some((option) => option.offsetTop > first.offsetTop);
  if (stacked) group.style.setProperty(OPTION_BASIS, '100%');
  group.dataset.layout = stacked ? 'stack' : 'row';
  group.style.height = height;
}

function useRowOrStack() {
  const groupRef = React.useRef<HTMLDivElement>(null);
  const widthRef = React.useRef<HTMLSpanElement>(null);

  // Every render: a label or the number of options may have changed.
  React.useLayoutEffect(() => {
    if (groupRef.current) arrange(groupRef.current);
  });

  // Watches an element without height: the group's own height changes with its layout, and a
  // resize callback that resizes its target counts as a loop.
  React.useLayoutEffect(() => {
    if (!widthRef.current || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => {
      if (groupRef.current) arrange(groupRef.current);
    });
    observer.observe(widthRef.current);
    return () => observer.disconnect();
  }, []);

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
  const { groupRef, widthRef } = useRowOrStack();
  const containerStyle: React.CSSProperties = {
    display: 'inline-flex',
    flexWrap: 'wrap',
    position: 'relative',
    boxSizing: 'border-box',
    width: 'fit-content',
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
    flex: `1 0 var(${OPTION_BASIS}, auto)`,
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
