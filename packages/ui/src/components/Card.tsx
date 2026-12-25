// server/src/components/ui/Card.tsx
import React from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { Slot } from '@radix-ui/react-slot';
import { ReflectionParentContext } from '../ui-reflection/ReflectionParentContext';
import { AutomationProps } from '../ui-reflection/types';
import { cn } from '../lib/utils';

/**
 * A card part's own size, dropped when the caller passes a larger one that wins over it.
 *
 * The parts join their classes without merging them, so the order of the stylesheet
 * decides, and Tailwind writes the sizes of one utility in name order: a caller's `p-8`
 * wins over `p-6`, its `p-4` does not. A named step comes after every number and would
 * beat both, so `stock`, the Tailwind size the step stands for, takes part in the
 * comparison in its place.
 */
function ownSize(step: string, stock: string, className = ''): string {
  const utility = stock.slice(0, stock.lastIndexOf('-') + 1);
  const callerWins = className
    .split(/\s+/)
    .some((name) => name.startsWith(utility) && name > stock);
  return callerWins ? '' : step;
}

export function Card({
  className,
  id,
  'data-automation-id': dataAutomationId,
  'data-automation-type': dataAutomationType,
  children,
  ref,
  ...props
}: React.HTMLAttributes<HTMLDivElement> & AutomationProps & { id?: string; ref?: React.Ref<HTMLDivElement> }) {
  const cardContent = (
    <div
      ref={ref}
      className={cn('rounded-lg border border-border bg-card text-card-foreground card-elevated', className)}
      id={id}
      data-automation-id={dataAutomationId}
      data-automation-type={dataAutomationType}
      {...props}
    >
      {children}
    </div>
  );

  // If this card has automation props, provide parent context for child components
  // Use the data-automation-id as the parent context value
  if (dataAutomationId) {
    return (
      <ReflectionParentContext.Provider value={dataAutomationId}>
        {cardContent}
      </ReflectionParentContext.Provider>
    );
  }

  return cardContent;
}

export function CardHeader({
  className,
  ref,
  ...props
}: React.HTMLAttributes<HTMLDivElement> & { ref?: React.Ref<HTMLDivElement> }) {
  return (
    <div
      ref={ref}
      className={`flex flex-col ${ownSize('space-y-title', 'space-y-1.5', className)} ${ownSize('p-card-header', 'p-6', className)} ${className ?? ''}`}
      {...props}
    />
  );
}

export function CardContent({
  className,
  ref,
  ...props
}: React.HTMLAttributes<HTMLDivElement> & { ref?: React.Ref<HTMLDivElement> }) {
  return <div ref={ref} className={`${ownSize('p-card', 'p-6', className)} pt-0 ${className ?? ''}`} {...props} />;
}

export function CardTitle({
  className,
  ref,
  ...props
}: React.HTMLAttributes<HTMLHeadingElement> & { ref?: React.Ref<HTMLParagraphElement> }) {
  return (
    <h3
      ref={ref}
      className={`text-lg font-semibold leading-none tracking-tight ${className ?? ''}`}
      {...props}
    />
  );
}

export function CardDescription({
  className,
  ref,
  ...props
}: React.HTMLAttributes<HTMLParagraphElement> & { ref?: React.Ref<HTMLParagraphElement> }) {
  return (
    <p
      ref={ref}
      className={`text-sm text-muted-foreground ${className ?? ''}`}
      {...props}
    />
  );
}

export function CardFooter({
  className,
  ref,
  ...props
}: React.HTMLAttributes<HTMLDivElement> & { ref?: React.Ref<HTMLDivElement> }) {
  return (
    <div
      ref={ref}
      className={`flex items-center gap-2 ${ownSize('p-card', 'p-6', className)} pt-0 ${className ?? ''}`}
      {...props}
    />
  );
}
