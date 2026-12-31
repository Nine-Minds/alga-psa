/** @vitest-environment jsdom */
import React from 'react';
import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { SubmissionAnswerList } from './SubmissionAnswerList';
import { projectReadableRecord } from '@alga-psa/authorization/recordProjection';

const MANAGER_ID = '6f1c2b8e-1d4a-4c3b-9a7e-2f5d8c9b0a11';
const TECH_ID = '0b7e4d2c-9f3a-4e1b-8c6d-5a2f1e3d4c55';

const formSchemaSnapshot = {
  fields: [
    { key: 'summary', type: 'short-text', label: 'Summary' },
    { key: 'manager', type: 'lookup', label: 'Manager', lookup: { entity: 'contact', scope: 'requester-client' } },
    { key: 'tech', type: 'lookup', label: 'Preferred technician', lookup: { entity: 'user', scope: 'tenant' } },
    { key: 'gone', type: 'lookup', label: 'Former manager', lookup: { entity: 'contact', scope: 'requester-client' } },
    { key: 'notes', label: 'Notes' },
  ],
};

describe('SubmissionAnswerList', () => {
  it.each([
    { checked: true, redactions: [], expected: 'Yes' },
    { checked: false, redactions: [], expected: 'No' },
    { checked: true, redactions: ['submitted_payload.needs_manager_approval'], expected: null },
    { checked: true, redactions: ['submitted_payload'], expected: null },
  ])('shows $expected for checkbox value $checked with redactions $redactions', ({ checked, redactions, expected }) => {
    const submission = projectReadableRecord('service_request_submission', {
      submission_id: 'submission-1',
      submitted_payload: { needs_manager_approval: checked },
    }, redactions);
    expect(submission).not.toBeNull();
    const { queryByText, unmount } = render(
      <SubmissionAnswerList
        formSchemaSnapshot={{ fields: [{ key: 'needs_manager_approval', type: 'checkbox', label: 'Manager Approval Required' }] }}
        payload={submission?.submitted_payload}
        attachments={[]}
        format={{ locale: 'en' }}
        labels={{ noResponse: 'No response', unnamedAttachment: 'Attachment' }}
      />
    );
    expect(queryByText('Manager Approval Required')?.nextSibling?.textContent ?? null).toBe(expected);
    unmount();
  });

  it('shows lookup answers by name and never prints the stored id', () => {
    const { container } = render(
      <SubmissionAnswerList
        formSchemaSnapshot={formSchemaSnapshot}
        payload={{ summary: 'New starter', manager: MANAGER_ID, tech: TECH_ID, gone: MANAGER_ID.replace('6f', '7f') }}
        attachments={[]}
        format={{
          referenceLabels: { manager: 'Alice Kansas', tech: 'Dorothy Gale' },
          unresolved: '(no longer available)',
        }}
        labels={{ noResponse: 'No response', unnamedAttachment: 'Attachment' }}
      />
    );

    expect(screen.getByText('Manager').nextSibling?.textContent).toBe('Alice Kansas');
    expect(screen.getByText('Preferred technician').nextSibling?.textContent).toBe('Dorothy Gale');
    expect(screen.getByText('Former manager').nextSibling?.textContent).toBe('(no longer available)');
    expect(screen.getByText('Notes').nextSibling?.textContent).toBe('No response');
    expect(container.textContent).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
  });

  it('localizes stored checkbox values when the form snapshot is withheld', () => {
    const { queryByText } = render(
      <SubmissionAnswerList
        formSchemaSnapshot={undefined}
        answerFieldsWithoutSnapshot={[
          { key: 'checked', type: 'checkbox' },
          { key: 'unchecked', type: 'checkbox' },
          { key: 'missing', type: 'checkbox' },
        ]}
        payload={{ checked: true, unchecked: false }}
        format={{ locale: 'fr', yes: 'Oui', no: 'Non' }}
        labels={{ noResponse: 'Sans réponse', unnamedAttachment: 'Pièce jointe' }}
      />
    );

    expect(queryByText('checked')?.nextSibling?.textContent).toBe('Oui');
    expect(queryByText('unchecked')?.nextSibling?.textContent).toBe('Non');
    expect(queryByText('missing')).toBeNull();
  });

  it('excludes equipment metadata from the legacy fallback', () => {
    const { container } = render(
      <SubmissionAnswerList
        formSchemaSnapshot={undefined}
        payload={{ note: 'Legacy answer', __equipment_names: { [`asset:${MANAGER_ID}`]: 'Stored equipment name' } }}
        format={{ locale: 'en' }}
        labels={{ noResponse: 'No response', unnamedAttachment: 'Attachment' }}
      />
    );

    expect(container.textContent).toBe('noteLegacy answer');
  });
});
