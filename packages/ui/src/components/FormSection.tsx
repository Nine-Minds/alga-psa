import React from 'react';
import { cn } from '../lib/utils';
import { LONG_WORDS, SectionColumns } from './SectionColumns';

interface FormSectionProps {
  title: string;
  /** One sentence: what the section is for. */
  description: React.ReactNode;
  children: React.ReactNode;
}

/**
 * A section of a `Form`: title and sentence at the left, fields at the right, a line above every
 * section but the first. A dialog that has sections takes `width="sections"`.
 */
export function FormSection({ title, description, children }: FormSectionProps): React.ReactElement {
  return (
    <section className="@container border-t border-border pt-field first:border-t-0 first:pt-0" data-form-section>
      <SectionColumns>
        <div className={cn('min-w-0 space-y-title', LONG_WORDS)}>
          <h3 className="font-semibold leading-5">{title}</h3>
          <p className="text-sm text-muted-foreground">{description}</p>
        </div>
        <div className="min-w-0 space-y-field">{children}</div>
      </SectionColumns>
    </section>
  );
}

const ROW_COLUMNS = { 2: 'sm:grid-cols-2', 3: 'sm:grid-cols-3' } as const;

/** Two or three fields beside each other. In a narrow window they stand under each other. */
export function FormRow({ columns = 2, children }: { columns?: 2 | 3; children: React.ReactNode }): React.ReactElement {
  return <div className={cn('grid grid-cols-1 items-start gap-field', ROW_COLUMNS[columns])}>{children}</div>;
}
