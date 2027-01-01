/* @vitest-environment jsdom */
/// <reference types="@testing-library/jest-dom/vitest" />

import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { IDocument } from '@alga-psa/types';
import { nativeTicketDataSource } from '../../../lib/nativeTicketDataSource';
import { TicketDataSourceProvider } from '../TicketDataSourceContext';
import { DocumentsTile } from './DocumentsTile';

vi.mock('next-auth/react', () => ({
  useSession: () => ({ data: { user: { id: 'user-1' } } }),
}));

vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({
    t: (_key: string, fallback?: string) => fallback ?? _key,
  }),
}));

// The manager dialog is closed in these tests; stub it so the grid rows can be
// asserted without mounting the documents cross-feature context.
vi.mock('./../TicketDocumentsSection', () => ({
  default: () => null,
}));

vi.mock('@alga-psa/core/context/DocumentsCrossFeatureContext', () => ({
  useDocumentsCrossFeature: () => ({
    renderDocuments: ({ documentToOpen, onDocumentClosed, readOnly }: any) => (
      <div role="dialog" aria-label={documentToOpen.document_name} data-document-id={documentToOpen.document_id}
        data-read-only={String(readOnly)}>
        <button onClick={onDocumentClosed}>Close viewer</button>
      </div>
    ),
  }),
}));

const documents = [
  {
    document_id: 'doc-file',
    file_id: 'file-1',
    document_name: 'notes.pdf',
    mime_type: 'application/pdf',
    file_size: 2048,
  },
  {
    document_id: 'doc-voicemail',
    file_id: 'file-wav',
    document_name: 'voicemail.wav',
    mime_type: 'audio/wav',
    file_size: 8088,
  },
  {
    document_id: 'doc-block',
    file_id: null,
    document_name: 'Runbook',
    file_size: 0,
  },
] as unknown as IDocument[];

const noop = async () => {};

describe('DocumentsTile grid document cells', () => {
  it('serves file-backed documents and never requests file content for file-less ones', () => {
    render(
      <DocumentsTile id="docs" ticketId="t1" documents={documents} onDocumentCreated={noop} />,
    );

    expect(screen.getByText('notes.pdf').closest('a')).toHaveAttribute(
      'href',
      '/api/documents/view/file-1',
    );

    // An inbound voicemail recording is a real file but not previewable: its
    // link must download rather than hit the view route's 400.
    const voicemailLink = screen.getByText('voicemail.wav').closest('a');
    expect(voicemailLink).toHaveAttribute('href', '/api/documents/download/file-wav');
    expect(voicemailLink).toHaveAttribute('target', '_blank');

    const internalDocument = screen.getByRole('button', { name: /Runbook/ });
    expect(internalDocument).not.toHaveAttribute('href');
    expect(internalDocument).not.toHaveAttribute('target');
    fireEvent.click(internalDocument);
    expect(screen.getByRole('dialog', { name: 'Runbook' })).toHaveAttribute('data-document-id', 'doc-block');
    fireEvent.click(screen.getByText('Close viewer'));
    expect(screen.queryByRole('dialog', { name: 'Runbook' })).not.toBeInTheDocument();
    fireEvent.click(internalDocument);
    expect(screen.getByRole('dialog', { name: 'Runbook' })).toBeInTheDocument();
  });

  it.each([true, false])('tells the viewer whether the ticket screen is read-only (%s)', (readOnly) => {
    const dataSource = { ...nativeTicketDataSource, screen: { ...nativeTicketDataSource.screen, readOnly } };
    render(
      <TicketDataSourceProvider dataSource={dataSource}>
        <DocumentsTile id="docs" ticketId="t1" documents={documents} onDocumentCreated={noop} />
      </TicketDataSourceProvider>,
    );
    fireEvent.click(screen.getByRole('button', { name: /Runbook/ }));
    expect(screen.getByRole('dialog', { name: 'Runbook' })).toHaveAttribute('data-read-only', String(readOnly));
  });

  it('honours a host resolver for file-backed documents only', () => {
    render(
      <DocumentsTile
        id="docs-portal"
        ticketId="t1"
        documents={documents}
        onDocumentCreated={noop}
        resolveDocumentViewUrl={({ file_id, mime_type }) =>
          `/portal/documents/${mime_type === 'audio/wav' ? 'download' : 'view'}/${file_id}`
        }
      />,
    );

    expect(screen.getByText('notes.pdf').closest('a')).toHaveAttribute(
      'href',
      '/portal/documents/view/file-1',
    );
    expect(screen.getByText('voicemail.wav').closest('a')).toHaveAttribute(
      'href',
      '/portal/documents/download/file-wav',
    );
    expect(screen.getByText('notes.pdf').closest('a')).toHaveAttribute('target', '_blank');
    fireEvent.click(screen.getByRole('button', { name: /Runbook/ }));
    expect(screen.getByRole('dialog', { name: 'Runbook' })).toHaveAttribute('data-document-id', 'doc-block');
  });
});
