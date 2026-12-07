/** @vitest-environment jsdom */
import React from 'react';
import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { SubmissionAnswerList } from './SubmissionAnswerList';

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
});
