import React from 'react';
import { cn } from '../lib/utils';

// The columns follow the section's own width, not the window's, so the sidebar never squeezes them.
const TWO_COLUMNS = '@[900px]:grid-cols-[minmax(0,300px)_minmax(0,1fr)] @[900px]:gap-x-8';

// A word wider than the heading, such as a German compound, breaks instead of running under the
// controls beside it: with a hyphen where the browser knows the language. Shorter words stay whole.
export const LONG_WORDS = '[overflow-wrap:anywhere] supports-[hyphenate-limit-chars:20]:hyphens-auto [hyphenate-limit-chars:20_8_8]';

/**
 * The columns of a section: what it is at the left, its fields at the right, and one above the other
 * when the section is under 900px wide. `SettingsSection` and `FormSection` share them. The caller's
 * box around it is the `@container`.
 */
export function SectionColumns({ stacked = false, children }: { stacked?: boolean; children: React.ReactNode }) {
  return (
    <div className={cn('grid grid-cols-[minmax(0,1fr)] items-start gap-y-card-head', !stacked && TWO_COLUMNS)}>
      {children}
    </div>
  );
}
