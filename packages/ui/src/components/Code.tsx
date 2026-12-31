import React from 'react';
import { cn } from '../lib/utils';

interface BoxedProps {
  /** Draws the shared box around the text. */
  boxed?: boolean;
}

/** Code, or a value to copy, within a line. `font-code` and `font-identifier` mark a cell, a badge or a field. */
export function Code({ boxed = false, className, ...props }: React.ComponentPropsWithoutRef<'code'> & BoxedProps) {
  return (
    <code
      className={cn('font-code', boxed && 'rounded bg-[rgb(var(--color-border-100))] px-1.5 py-0.5', className)}
      {...props}
    />
  );
}

/** JSON, a log or a template on lines of its own. The caller sets the margin and the height it scrolls from. */
export function CodeBlock({ boxed = true, className, ...props }: React.ComponentPropsWithoutRef<'pre'> & BoxedProps) {
  return (
    <pre
      className={cn(
        'whitespace-pre-wrap break-words font-code',
        boxed &&
          'overflow-auto rounded-md border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-border-50))] p-tile text-xs text-[rgb(var(--color-text-800))]',
        className
      )}
      {...props}
    />
  );
}

const structuredTextTypes = new Set([
  'application/json', 'text/json', 'text/csv', 'text/tab-separated-values',
  'text/xml', 'text/html', 'text/css', 'text/javascript', 'text/typescript',
]);

/** Preserve line breaks in saved prose and uploads. Only known structured formats need fixed widths. */
export function TextPreview({ mimeType, className, children }: {
  mimeType?: string | null;
  className?: string;
  children: string;
}) {
  if (mimeType && structuredTextTypes.has(mimeType.split(';')[0].trim().toLowerCase())) {
    return <CodeBlock boxed={false} className={className}>{children}</CodeBlock>;
  }
  return <div className={cn('whitespace-pre-wrap break-words', className)}>{children}</div>;
}

/** A key to press. `Kbd` from keyboard-shortcuts writes a whole binding with it. */
export function KeyCap({ className, ...props }: React.ComponentPropsWithoutRef<'kbd'>) {
  return (
    <kbd
      className={cn(
        'rounded border border-[rgb(var(--color-border-300))] bg-[rgb(var(--color-background))] px-1.5 py-0.5 font-code',
        className
      )}
      {...props}
    />
  );
}
