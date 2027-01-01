import * as React from 'react';
import { cn } from '../lib/utils';

const WIDTHS = {
  /** A form: sign-in, set a password. */
  form: 'max-w-md',
  /** A message or an answer: a survey, a paid invoice. */
  message: 'max-w-xl',
  /** A document to decide on. */
  document: 'max-w-2xl',
  /** Legal text. */
  text: 'max-w-4xl',
} as const;

interface PublicPageProps extends React.HTMLAttributes<HTMLDivElement> {
  width?: keyof typeof WIDTHS;
  /** `top` for a page longer than the window. */
  align?: 'center' | 'top';
}

/**
 * The frame of a page outside the app: sign-in, accept, pay, share, survey, legal text. One column in the
 * middle of the window, one page edge from its sides. `className` is for the ground behind it.
 * The rules are in docs/ui/design_guidelines.md ("Dialogs and drawers", "Public pages").
 */
export function PublicPage({ width = 'form', align = 'center', className, children, ...rest }: PublicPageProps) {
  return (
    <div
      className={cn('flex min-h-screen flex-col items-center p-page-edge', align === 'center' && 'justify-center', className)}
      {...rest}
    >
      <div className={cn('w-full space-y-block', WIDTHS[width])}>{children}</div>
    </div>
  );
}

export default PublicPage;
