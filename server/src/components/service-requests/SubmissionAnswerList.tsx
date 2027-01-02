import React from 'react';
import {
  EQUIPMENT_NAMES_PAYLOAD_KEY,
  groupFormElementsBySection,
  isDisplayElement,
  type FormAnswerDisplayFormat,
} from '../../lib/service-requests/formSchema';
import type { SubmissionAnswerFieldWithoutSnapshot } from '../../lib/service-requests/submissionHistory';
import { getSubmissionFieldDisplay } from '../../app/client-portal/request-services/submissionFieldPresentation';

export interface SubmissionAnswerAttachment {
  submission_attachment_id: string;
  field_key?: string | null;
  file_name?: string | null;
}

interface SubmissionAnswerListProps {
  /** The form schema the submission was made against (its version snapshot), not the current draft. */
  formSchemaSnapshot: unknown;
  answerFieldsWithoutSnapshot?: SubmissionAnswerFieldWithoutSnapshot[];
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
  answerFieldsWithoutSnapshot,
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
  // An explicit list, even when empty, is the only source of fields for a
  // withheld snapshot. Legacy or empty schemas can still use payload keys.
  const displayFields: any[] = answerFieldsWithoutSnapshot ??
    (fields.length > 0 ? fields : Object.keys(answers).map((key) => ({ key, label: key })));
  // Answers read in the shape the form was authored in: each section's questions under it.
  // Display blocks carry no answer, so they only contribute their section heading.
  const answerGroups = groupFormElementsBySection(displayFields).map((group) => ({
    section: group.section,
    elements: group.elements.filter((element: any) => !isDisplayElement(element)),
  }));

  return (
    <dl className="space-y-block">
      {answerGroups.map((group, groupIndex) => (
        <div key={group.section?.key ?? `group-${groupIndex}`} className="space-y-head">
          {group.section ? (
            <p className="text-sm font-semibold text-[rgb(var(--color-text-800))]">
              {group.section.label ?? group.section.key}
            </p>
          ) : null}
          {group.elements.map((field: any, index: number) => {
            const key = typeof field?.key === 'string' ? field.key : `field_${index}`;
            if (key === EQUIPMENT_NAMES_PAYLOAD_KEY || withheldAnswerKeys?.includes(key)) return null;
            const label = typeof field?.label === 'string' ? field.label : key;
            const display = answerFieldsWithoutSnapshot && field.referenceLabel !== undefined
              ? { kind: 'text' as const, text: field.referenceLabel }
              : getSubmissionFieldDisplay(field, displayFields, payload, attachments, format);
            if (display.kind === 'withheld' || (field?.type === 'checkbox' && display.kind === 'missing')) return null;
            return (
              <div
                key={key}
                className="rounded border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-card))] p-inset"
              >
                <dt className="text-xs font-semibold text-[rgb(var(--color-text-700))]">{label}</dt>
                <dd className="text-sm">
                  {display.kind === 'missing' ? (
                    <span className="text-[rgb(var(--color-text-500))]">{labels.noResponse}</span>
                  ) : display.kind === 'attachments' ? (
                    <ul className="space-y-fact">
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
