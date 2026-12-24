import React from 'react';
import {
  groupFormElementsBySection,
  isDisplayElement,
  type FormAnswerDisplayFormat,
} from '../../lib/service-requests/formSchema';
import { getSubmissionFieldDisplay } from '../../app/client-portal/request-services/submissionFieldPresentation';

export interface SubmissionAnswerAttachment {
  submission_attachment_id: string;
  field_key?: string | null;
  file_name?: string | null;
}

interface SubmissionAnswerListProps {
  /** The form schema the submission was made against (its version snapshot), not the current draft. */
  formSchemaSnapshot: unknown;
  payload: Record<string, unknown> | null | undefined;
  withheldAnswerKeys?: readonly string[];
  attachments?: ReadonlyArray<SubmissionAnswerAttachment>;
  /** Reader's language plus resolved lookup names, so a lookup answer reads as a name, never an id. */
  format: FormAnswerDisplayFormat;
  labels: { noResponse: string; unnamedAttachment: string };
}

/**
 * A submission's answers as label/value rows, grouped under the form's sections. Read by the
 * client portal's request detail and by the MSP submission detail, so both show the same thing
 * the ticket shows: each value through `describeFormAnswer`.
 */
export function SubmissionAnswerList({
  formSchemaSnapshot,
  payload,
  withheldAnswerKeys,
  attachments,
  format,
  labels,
}: SubmissionAnswerListProps) {
  const answers = payload ?? {};
  const fields = Array.isArray((formSchemaSnapshot as any)?.fields)
    ? ((formSchemaSnapshot as any).fields as any[])
    : [];
  // Legacy or empty-schema submissions have no snapshot fields: derive them
  // from the payload so answers still render as label/value rows.
  const displayFields: any[] =
    fields.length > 0 ? fields : Object.keys(answers).map((key) => ({ key, label: key }));
  // Answers read in the shape the form was authored in: each section's questions under it.
  // Display blocks carry no answer, so they only contribute their section heading.
  const answerGroups = groupFormElementsBySection(displayFields).map((group) => ({
    section: group.section,
    elements: group.elements.filter((element: any) => !isDisplayElement(element)),
  }));

  return (
    <dl className="space-y-4">
      {answerGroups.map((group, groupIndex) => (
        <div key={group.section?.key ?? `group-${groupIndex}`} className="space-y-2">
          {group.section ? (
            <p className="text-sm font-semibold text-[rgb(var(--color-text-800))]">
              {group.section.label ?? group.section.key}
            </p>
          ) : null}
          {group.elements.map((field: any, index: number) => {
            const key = typeof field?.key === 'string' ? field.key : `field_${index}`;
            if (withheldAnswerKeys?.includes(key)) return null;
            const label = typeof field?.label === 'string' ? field.label : key;
            const display = getSubmissionFieldDisplay(
              field,
              displayFields,
              payload,
              attachments,
              format
            );
            if (display.kind === 'withheld' || (field?.type === 'checkbox' && display.kind === 'missing')) return null;
            return (
              <div
                key={key}
                className="rounded border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-card))] p-2"
              >
                <dt className="text-xs font-semibold text-[rgb(var(--color-text-700))]">{label}</dt>
                <dd className="text-sm">
                  {display.kind === 'missing' ? (
                    <span className="text-[rgb(var(--color-text-500))]">{labels.noResponse}</span>
                  ) : display.kind === 'attachments' ? (
                    <ul className="space-y-1">
                      {(display.attachments ?? []).map((attachment) => (
                        <li key={`${key}-${attachment.submission_attachment_id}`}>
                          <span className="font-medium">
                            {attachment.file_name ?? labels.unnamedAttachment}
                          </span>
                        </li>
                      ))}
                    </ul>
                  ) : (
                    display.text
                  )}
                </dd>
              </div>
            );
          })}
        </div>
      ))}
    </dl>
  );
}
