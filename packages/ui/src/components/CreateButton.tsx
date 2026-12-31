'use client';

import * as React from 'react';
import Link from 'next/link';
import { Plus } from 'lucide-react';
import { AutomationProps } from '../ui-reflection/types';
import { useCollapseToIcon } from '../hooks/useCollapseToIcon';
import { cn } from '../lib/utils';
import { Button, type ButtonProps } from './Button';
import Spinner from './Spinner';
import { Tooltip } from './Tooltip';

// Literal strings, so Tailwind generates them. A collapsed button is as wide as its size step is tall.
const COLLAPSED = {
  default: 'data-[create-collapsed]:w-control data-[create-collapsed]:px-0',
  xs: 'data-[create-collapsed]:w-control-xs data-[create-collapsed]:px-0',
  sm: 'data-[create-collapsed]:w-control-sm data-[create-collapsed]:px-0',
  lg: 'data-[create-collapsed]:w-control-lg data-[create-collapsed]:px-0',
  icon: '',
  'icon-xs': '',
  'icon-bare': '',
  inline: '',
  row: '',
} as const;

/** The variants with white text on a solid fill, which need the white spinner. */
const SOLID = ['default', 'destructive', 'accent', 'secondary'];

/** `variant="link"`: a small text link inside a tile or a panel, in the text size around it. */
const LINK = 'rounded-none [&_svg]:h-3 [&_svg]:w-3';

export interface CreateButtonProps extends Omit<ButtonProps, 'children' | 'asChild' | 'label' | 'tooltip' | 'tooltipText'> {
  /** The full translated text: "New ticket", "Add line". Never put together from "New" and a name. */
  label: string;
  /** Where it leads, for a create form with a page of its own. */
  href?: string;
  /** `auto`: the plus alone where the row has no room for the text. `always`: the plus alone. */
  collapse?: 'auto' | 'always';
  /** The create form is on its way: a spinner in place of the plus, and the button is disabled. */
  busy?: boolean;
}

/**
 * The one button that starts something new: a plus and its text. "New <thing>" starts a record of
 * its own, "Add <thing>" puts something into the record on screen. The rule is in
 * docs/ui/design_guidelines.md ("Create buttons").
 */
export function CreateButton({
  id,
  label,
  href,
  collapse = 'auto',
  busy = false,
  variant,
  size: ownSize = 'default',
  className,
  disabled,
  onFocus,
  ref: forwardedRef,
  ...props
}: CreateButtonProps & AutomationProps) {
  const { ref: rowRef, collapsed: noRoom } = useCollapseToIcon(label, collapse === 'auto');
  const [tooltipOpen, setTooltipOpen] = React.useState(false);
  const collapsed = collapse === 'always' || noRoom;
  const size = variant === 'link' ? 'inline' : ownSize ?? 'default';

  const ref = React.useCallback((node: HTMLButtonElement | null) => {
    rowRef.current = node;
    if (typeof forwardedRef === 'function') forwardedRef(node);
    else if (forwardedRef) forwardedRef.current = node;
  }, [rowRef, forwardedRef]);

  const content = (
    <>
      {busy ? <Spinner size="button" variant={SOLID.includes(variant ?? 'default') ? 'inverted' : 'default'} /> : <Plus className="h-4 w-4 shrink-0" aria-hidden="true" />}
      <span className="whitespace-nowrap group-data-[create-collapsed]:sr-only">{label}</span>
    </>
  );

  return (
    <Tooltip content={label} open={collapsed && tooltipOpen} onOpenChange={setTooltipOpen}>
      <Button
        {...props}
        id={id}
        ref={ref}
        variant={variant}
        size={size}
        label={label}
        disabled={disabled || busy}
        asChild={Boolean(href)}
        // Keyboard focus opens the tooltip; focus moved by a script after a click must not.
        onFocus={(event) => {
          onFocus?.(event);
          if (!event.currentTarget.matches(':focus-visible')) event.preventDefault();
        }}
        className={cn(COLLAPSED[size], variant === 'link' && LINK, className)}
        {...(collapse === 'always' ? { 'data-create-collapsed': '' } : null)}
      >
        {href ? <Link href={href}>{content}</Link> : content}
      </Button>
    </Tooltip>
  );
}

export default CreateButton;
