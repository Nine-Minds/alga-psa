'use client'

import * as React from 'react'
import { Slot } from '@radix-ui/react-slot'
import { cva, type VariantProps } from 'class-variance-authority'
import { cn } from '../lib/utils'
import { useTranslation } from '../lib/i18n/client'
import { useRegisterUIComponent } from '../ui-reflection/useRegisterUIComponent';
import { ButtonComponent, AutomationProps } from '../ui-reflection/types';
import { withDataAutomationId } from '../ui-reflection/withDataAutomationId';
import { useAutomationIdAndRegister } from '../ui-reflection/useAutomationIdAndRegister'
import { CommonActions } from '../ui-reflection/actionBuilders'

const buttonVariants = cva(
  'inline-flex items-center justify-center gap-toolbar rounded-md text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary-500 focus-visible:ring-offset-2 disabled:pointer-events-none disabled:opacity-50 ring-offset-background relative',
  {
    variants: {
      variant: {
        default: 'bg-[rgb(var(--color-primary-500))] text-white hover:bg-[rgb(var(--color-primary-600))] dark:bg-[rgb(var(--color-primary-400))] dark:hover:bg-[rgb(var(--color-primary-500))]',
        destructive: 'bg-[rgb(var(--color-accent-500))] text-white hover:bg-[rgb(var(--color-accent-600))] dark:bg-[rgb(var(--color-accent-300))] dark:hover:bg-[rgb(var(--color-accent-400))]',
        accent: 'bg-[rgb(var(--color-accent-500))] text-white hover:bg-[rgb(var(--color-accent-600))] dark:bg-[rgb(var(--color-accent-300))] dark:hover:bg-[rgb(var(--color-accent-400))]',
        outline: 'border border-[rgb(var(--color-border-400))] text-[rgb(var(--color-text-700))] hover:bg-[rgb(var(--color-primary-50))] hover:text-[rgb(var(--color-primary-700))]',
        secondary: 'bg-[rgb(var(--color-secondary-500))] text-white hover:bg-[rgb(var(--color-secondary-600))] dark:bg-[rgb(var(--color-secondary-300))] dark:hover:bg-[rgb(var(--color-secondary-400))]',
        ghost: 'text-[rgb(var(--color-text-700))] hover:bg-[rgb(var(--color-primary-200))] hover:text-[rgb(var(--color-primary-700))] dark:hover:bg-[rgb(var(--color-primary-400)/0.30)] dark:hover:text-[rgb(var(--color-primary-800))]',
        link: 'underline-offset-4 hover:underline text-[rgb(var(--color-primary-500))]',
        // Tinted fill, neutral ink — the chip rule. Brand-on-brand bottomed out at
        // 3.58:1, and an alpha tint needs no dark: variant to stay a mid-tone.
        soft: 'bg-[rgb(var(--color-primary-500)/0.18)] text-[rgb(var(--color-text-900))] hover:bg-[rgb(var(--color-primary-500)/0.26)]',
        dashed: 'bg-[rgb(var(--color-primary-500)/0.12)] text-[rgb(var(--color-text-900))] border-2 border-dashed border-[rgb(var(--color-primary-500)/0.45)] hover:bg-[rgb(var(--color-primary-500)/0.20)] hover:border-[rgb(var(--color-primary-500)/0.65)]',
        icon: 'text-[rgb(var(--color-text-500))] hover:text-[rgb(var(--color-text-900))]',
      },
      // The step is a minimum: a label that wraps makes the button taller instead of being cut.
      // `h-fit` and not `h-auto`, which a flex row would stretch to its tallest item.
      // A collapsed CreateButton shows its plus alone, as wide as the step is tall.
      size: {
        default: 'h-fit min-h-control py-1 px-control-x data-[create-collapsed]:w-control data-[create-collapsed]:px-0',
        /** An icon alone: a square as tall as a control, the small square, or the bare 16px icon. */
        icon: 'h-control w-control shrink-0 p-0',
        'icon-xs': 'h-control-xs w-control-xs shrink-0 p-0',
        'icon-bare': 'h-4 w-4 shrink-0 p-0',
        /** A link inside a sentence, in the text size around it. */
        inline: 'h-auto min-h-0 p-0 text-[length:inherit]',
        /** A button that is a whole row: as tall as its content, text at the left. */
        row: 'w-full h-fit justify-start text-left px-tile-x py-list-row',
        xs: 'h-fit min-h-control-xs py-0.5 px-2 text-xs data-[create-collapsed]:w-control-xs data-[create-collapsed]:px-0',
        sm: 'h-fit min-h-control-sm py-1 px-control-x-sm rounded-md data-[create-collapsed]:w-control-sm data-[create-collapsed]:px-0',
        lg: 'h-fit min-h-control-lg py-1 px-[calc(var(--ui-space-control-x)*2)] rounded-md data-[create-collapsed]:w-control-lg data-[create-collapsed]:px-0',
      },
      tooltip: {
        true: 'group',
        false: '',
      }
    },
    defaultVariants: {
      variant: 'default',
      size: 'default',
      tooltip: false
    },
  }
)

export interface ButtonProps
  extends React.ButtonHTMLAttributes<HTMLButtonElement>,
    VariantProps<typeof buttonVariants> {
  asChild?: boolean;
  tooltipText?: string;
  /** Unique identifier for UI reflection system */
  id: string;
  /** Label text for UI reflection system */
  label?: string;
  /** Ref for the button element */
  ref?: React.Ref<HTMLButtonElement>;
}

function Button({
  className,
  variant,
  size,
  asChild = false,
  tooltipText,
  tooltip,
  id,
  label,
  disabled,
  children,
  type = 'button',
  ref: forwardedRef,
  ...props
}: ButtonProps & AutomationProps) {
  const { t } = useTranslation('common')
  const Comp = asChild ? Slot : 'button'
  const buttonRef = React.useRef<HTMLButtonElement | null>(null)
  const [tooltipPosition, setTooltipPosition] = React.useState({ x: 0, y: 0 })

  const mergedRef = React.useCallback(
    (node: HTMLButtonElement | null) => {
      buttonRef.current = node;
      if (typeof forwardedRef === 'function') {
        forwardedRef(node);
      } else if (forwardedRef) {
        forwardedRef.current = node;
      }
    },
    [forwardedRef]
  );

  // Get the current label text, trying multiple sources
  const currentLabel = React.useMemo(() => {
    if (label) return label;
    if (typeof children === 'string') return children;
    if (React.isValidElement(children)) {
      const childProps = children.props as { children?: React.ReactNode };
      if (typeof childProps.children === 'string') {
        return childProps.children;
      }
    }
    return undefined;
  }, [label, children]);

  // Register with UI reflection system if id is provided
  const { automationIdProps: buttonProps, updateMetadata } = useAutomationIdAndRegister<ButtonComponent>({
    type: 'button',
    id,
    label: currentLabel,
    disabled,
    variant: variant || undefined
  }, () => [
    CommonActions.click(currentLabel ? t('button.actions.clickLabel', { label: currentLabel }) : t('button.actions.click')),
    CommonActions.focus(t('button.actions.focus'))
  ]);

  // Update metadata when disabled state or label changes
  React.useEffect(() => {
    if (updateMetadata) {
      updateMetadata({
        disabled,
        label: currentLabel,
        variant: variant || undefined
      });
    }
  }, [disabled, currentLabel, variant, updateMetadata]);

  // When asChild is true, Slot passes props to children, so we can't use a Fragment
  // (Fragments don't accept className). Skip tooltip support for asChild buttons.
  const content = asChild ? children : (
    <>
      {children}
      {tooltipText && (
        <span
          className="fixed invisible group-hover:visible opacity-0 group-hover:opacity-100 transition-opacity
          bg-[rgb(var(--color-text-800))] px-2 py-1 rounded-md text-[rgb(var(--color-text-50))] text-xs whitespace-nowrap
          shadow-md
          border border-[rgb(var(--color-border-300))]
          z-[9999]"
          style={{
            left: `${tooltipPosition.x}px`,
            top: `${tooltipPosition.y}px`,
            transform: 'translate(-50%, -100%) translateY(-8px)'
          }}
        >
          {tooltipText}
        </span>
      )}
    </>
  );

  return (
    <Comp
      className={cn(
        buttonVariants({ variant, size, tooltip, className }),
        'group'
      )}
      type={type}
      ref={mergedRef}
      {...buttonProps}
      disabled={disabled}
      {...props}
    >
      {content}
    </Comp>
  )
}

export { Button, buttonVariants }
