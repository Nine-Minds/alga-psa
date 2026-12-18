'use client';

import { useContext } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { AutomationProps } from '../ui-reflection/types';
import { Button } from './Button';
import { UnsavedChangesContext } from '../context/UnsavedChangesContext';

interface BackNavProps extends AutomationProps {
  children: React.ReactNode;
  href?: string;
  /** Stable id for the button; defaults to the shared back-navigation id. */
  id?: string;
  variant?: 'soft' | 'ghost';
  size?: 'default' | 'sm';
  /**
   * When true and the current URL carries `returnFilters`, append that query
   * string to `href` so the list the user came from is restored with its filters.
   */
  restoreReturnFilters?: boolean;
}

export default function BackNav({ children, href, id = 'back-navigation-button', variant = 'soft', size = 'default', restoreReturnFilters = false }: BackNavProps) {
  const router = useRouter();
  const searchParams = useSearchParams();

  // Try to use unsaved changes context if available
  const unsavedChangesContext = useContext(UnsavedChangesContext);

  const handleNavigation = () => {
    const navigateAction = () => {
      if (href) {
        // useSearchParams().get() already decodes `returnFilters` once, which
        // yields the list's raw query string. Do not decode it again.
        // NOTE: this works even when the record was opened in a new tab, as
        // the returnFilters query param is preserved in the URL.
        const filtersQuery = restoreReturnFilters ? (searchParams?.get('returnFilters') ?? '') : '';

        if (filtersQuery) {
          router.push(`${href}${href.includes('?') ? '&' : '?'}${filtersQuery}`);
        } else {
          router.push(href);
        }
      } else {
        router.back();
      }
    };

    // If unsaved changes context is available, use it to confirm navigation
    if (unsavedChangesContext) {
      unsavedChangesContext.confirmNavigation(navigateAction);
    } else {
      navigateAction();
    }
  };

  return (
    <Button
      id={id}
      variant={variant}
      size={size}
      onClick={handleNavigation}
    >
      {children}
    </Button>
  );
}
