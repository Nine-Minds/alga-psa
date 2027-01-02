import { describe, expect, it } from 'vitest';

import { shouldSkipApiKeyAuth } from 'server/src/middleware';

describe('shouldSkipApiKeyAuth', () => {
  it('exempts only the session-authenticated Quick View contact route', () => {
    expect(shouldSkipApiKeyAuth('/api/clients/quick-view/contacts')).toBe(true);
    expect(shouldSkipApiKeyAuth('/api/clients/quick-view/contacts/extra')).toBe(false);
    expect(shouldSkipApiKeyAuth('/api/clients/quick-view/contactsevil')).toBe(false);
  });

  it('delegates only a single call audio download to session authentication', () => {
    const path = '/api/telephony/call-recordings/';
    expect(shouldSkipApiKeyAuth(path + 'artifact-id')).toBe(true);
    expect(shouldSkipApiKeyAuth(path)).toBe(false);
    expect(shouldSkipApiKeyAuth(path + 'artifact-id/extra')).toBe(false);
  });

  it('lets recipient-bound attachment links authenticate in their session-aware handler', () => {
    expect(shouldSkipApiKeyAuth('/api/ticket-comment-attachments/download')).toBe(true);
    expect(shouldSkipApiKeyAuth('/api/ticket-comment-attachments/download-malicious')).toBe(false);
  });
  it('allows SCIM routes to perform Bearer authentication in the route handler', () => {
    expect(shouldSkipApiKeyAuth('/api/scim/v2/connection-id/Users')).toBe(true);
    expect(shouldSkipApiKeyAuth('/api/scim-malicious/v2/connection-id/Users')).toBe(false);
  });

  it('lets the smart ticket search stream authenticate its session in the route handler', () => {
    expect(shouldSkipApiKeyAuth('/api/smart-search/ticket/stream')).toBe(true);
    expect(shouldSkipApiKeyAuth('/api/smart-search/project/stream')).toBe(true);
    // Other ticket API routes still need an API key.
    expect(shouldSkipApiKeyAuth('/api/tickets/123')).toBe(false);
  });

  it('lets the session-authenticated label endpoints (pdf, templates, linked-assets) through, and only those', () => {
    for (const p of ['/api/labels/pdf', '/api/labels/templates', '/api/labels/linked-assets']) {
      expect(shouldSkipApiKeyAuth(p)).toBe(true);
    }
    expect(shouldSkipApiKeyAuth('/api/labels/pdf/extra')).toBe(false);
    expect(shouldSkipApiKeyAuth('/api/labels/other')).toBe(false);
  });

  it('lets the session-authenticated staging box manifest through, and only that shape', () => {
    expect(shouldSkipApiKeyAuth('/api/projects/staging/containers/0b57a1e2-7b41-4c1f-a0d3-1d2e3f4a5b6c/manifest')).toBe(true);
    expect(shouldSkipApiKeyAuth('/api/projects/staging/containers/x/manifest/extra')).toBe(false);
    expect(shouldSkipApiKeyAuth('/api/projects/staging/containers')).toBe(false);
    expect(shouldSkipApiKeyAuth('/api/projects/123')).toBe(false);
  });

  it('lets the session-authenticated RMA document route through, and only that shape', () => {
    expect(shouldSkipApiKeyAuth('/api/inventory/rma/0b57a1e2-7b41-4c1f-a0d3-1d2e3f4a5b6c/document')).toBe(true);
    expect(shouldSkipApiKeyAuth('/api/inventory/rma/x/document/extra')).toBe(false);
    expect(shouldSkipApiKeyAuth('/api/inventory/rma/x')).toBe(false);
    expect(shouldSkipApiKeyAuth('/api/inventory/rma/a/b/document')).toBe(false);
  });

  it('lets the resumable document upload routes authenticate in their handlers, and only those shapes', () => {
    const id = '0b57a1e2-7b41-4c1f-a0d3-1d2e3f4a5b6c';
    expect(shouldSkipApiKeyAuth('/api/documents/uploads')).toBe(true);
    expect(shouldSkipApiKeyAuth(`/api/documents/uploads/${id}`)).toBe(true);
    expect(shouldSkipApiKeyAuth(`/api/documents/uploads/${id}/complete`)).toBe(true);
    expect(shouldSkipApiKeyAuth(`/api/documents/uploads/${id}/other`)).toBe(false);
    expect(shouldSkipApiKeyAuth(`/api/documents/uploads/${id}/complete/extra`)).toBe(false);
    expect(shouldSkipApiKeyAuth('/api/documents/uploadsevil')).toBe(false);
  });

  it('allows the Teams package download route to use session auth', () => {
    expect(shouldSkipApiKeyAuth('/api/teams/package/download')).toBe(true);
  });

  it('allows the Teams artifact webhook (Microsoft Graph notifications, clientState-authenticated)', () => {
    expect(shouldSkipApiKeyAuth('/api/teams/webhooks/recordings')).toBe(true);
  });

  it('allows document preview routes to use session auth', () => {
    expect(shouldSkipApiKeyAuth('/api/documents/123/preview')).toBe(true);
    expect(shouldSkipApiKeyAuth('/api/documents/123/thumbnail')).toBe(true);
  });

  it('allows document download/content routes to use session auth (e.g. meeting transcripts)', () => {
    expect(shouldSkipApiKeyAuth('/api/documents/123/download')).toBe(true);
    expect(shouldSkipApiKeyAuth('/api/documents/123/content')).toBe(true);
  });

  it('lets only client portal document file and export handlers authenticate the portal session', () => {
    const documentId = '2187d639-b796-4b0e-b760-8a2576bb435f';
    expect(shouldSkipApiKeyAuth(`/api/client-portal/documents/${documentId}/file`)).toBe(true);
    expect(shouldSkipApiKeyAuth(`/api/client-portal/documents/${documentId}/export`)).toBe(true);

    // The exception is bound to the two intended handlers and one document ID segment.
    expect(shouldSkipApiKeyAuth(`/api/client-portal/documents/${documentId}/content`)).toBe(false);
    expect(shouldSkipApiKeyAuth(`/api/client-portal/documents/${documentId}/file/other`)).toBe(false);
    expect(shouldSkipApiKeyAuth('/api/client-portal/documents/file')).toBe(false);
    expect(shouldSkipApiKeyAuth(`/api/client-portal/documents/${documentId}/export-malicious`)).toBe(false);
    expect(shouldSkipApiKeyAuth('/api/instanceinfo')).toBe(false);
  });

  it('allows the Teams online-meeting recording proxy to use session auth', () => {
    expect(shouldSkipApiKeyAuth('/api/online-meetings/recordings/artifact-123')).toBe(true);
  });

  it('allows 3CX CRM template routes (per-tenant Bearer ApiKey verified in the route)', () => {
    expect(shouldSkipApiKeyAuth('/api/telephony/3cx/abc123def456/lookup')).toBe(true);
    expect(shouldSkipApiKeyAuth('/api/telephony/3cx/abc123def456/lookup-by-email')).toBe(true);
    expect(shouldSkipApiKeyAuth('/api/telephony/3cx/abc123def456/search')).toBe(true);
    expect(shouldSkipApiKeyAuth('/api/telephony/3cx/abc123def456/report-call')).toBe(true);
    expect(shouldSkipApiKeyAuth('/api/telephony/3cx-malicious/x/lookup')).toBe(false);
  });

  it('allows public appointment calendar downloads from email links', () => {
    expect(shouldSkipApiKeyAuth('/api/calendar/appointment/2187d639-b796-4b0e-b760-8a2576bb435f.ics')).toBe(true);
  });

  it('allows the email watch refresh route to use session auth', () => {
    expect(shouldSkipApiKeyAuth('/api/email/refresh-watch')).toBe(true);
  });

  it('lets IMAP maintenance routes authenticate their own browser session', () => {
    expect(shouldSkipApiKeyAuth('/api/email/imap/resync')).toBe(true);
    expect(shouldSkipApiKeyAuth('/api/email/imap/reconnect')).toBe(true);
    expect(shouldSkipApiKeyAuth('/api/email/imap')).toBe(false);
  });

  it('allows workflow run APIs to use MSP session auth', () => {
    expect(shouldSkipApiKeyAuth('/api/workflow-runs')).toBe(true);
    expect(shouldSkipApiKeyAuth('/api/workflow-runs/run-123/audit/export')).toBe(true);
    expect(shouldSkipApiKeyAuth('/api/workflow-runs/run-123')).toBe(true);
  });

  it('allows workflow definition APIs to use MSP session auth', () => {
    expect(shouldSkipApiKeyAuth('/api/workflow-definitions')).toBe(true);
    expect(shouldSkipApiKeyAuth('/api/workflow-definitions/workflow-123/audit/export')).toBe(true);
  });

  it('allows ticket live token APIs to use MSP session auth', () => {
    expect(shouldSkipApiKeyAuth('/api/tickets/ticket-123/live-token')).toBe(true);
  });

  it('allows the ticket original-email view to use session auth', () => {
    expect(shouldSkipApiKeyAuth('/api/tickets/ticket-123/email-html')).toBe(true);
    expect(shouldSkipApiKeyAuth('/api/tickets/ticket-123/comments')).toBe(false);
  });

  it('delegates the single-ticket close warning to session authentication', () => {
    expect(shouldSkipApiKeyAuth('/api/tickets/ticket-123/open-email-conversations')).toBe(true);
    expect(shouldSkipApiKeyAuth('/api/tickets/ticket-123/open-email-conversations-extra')).toBe(false);
    expect(shouldSkipApiKeyAuth('/api/tickets/ticket-123/open-email-conversations/extra')).toBe(false);
    expect(shouldSkipApiKeyAuth('/api/tickets/ticket-123/extra/open-email-conversations')).toBe(false);
    expect(shouldSkipApiKeyAuth('/api/tickets/open-email-conversations')).toBe(false);
    expect(shouldSkipApiKeyAuth('/api/conversation-files/file-123')).toBe(true);
    expect(shouldSkipApiKeyAuth('/api/conversation-files')).toBe(false);
    expect(shouldSkipApiKeyAuth('/api/conversation-files/file-123/extra')).toBe(false);
  });

  it('allows the Level.io webhook route (X-Alga-Webhook-Secret authenticated in-route)', () => {
    expect(shouldSkipApiKeyAuth('/api/webhooks/levelio')).toBe(true);
    expect(shouldSkipApiKeyAuth('/api/webhooks/levelio/')).toBe(true);
  });

  it('exempts the session-authenticated workspace export POST exactly, never a sibling or deeper route', () => {
    expect(shouldSkipApiKeyAuth('/api/co-management/export')).toBe(true);
    expect(shouldSkipApiKeyAuth('/api/co-management/export/evil')).toBe(false);
    expect(shouldSkipApiKeyAuth('/api/co-management/exportevil')).toBe(false);
    expect(shouldSkipApiKeyAuth('/api/co-management/other')).toBe(false);
  });

  it('exempts the Level.io route exactly, never a prefixed or deeper sibling', () => {
    expect(shouldSkipApiKeyAuth('/api/webhooks/levelioevil')).toBe(false);
    expect(shouldSkipApiKeyAuth('/api/webhooks/levelio-extra')).toBe(false);
    expect(shouldSkipApiKeyAuth('/api/webhooks/levelio.more')).toBe(false);
    expect(shouldSkipApiKeyAuth('/api/webhooks/levelio/malicious')).toBe(false);
  });

  it('allows the Datto RMM webhook route (X-Alga-Webhook-Secret authenticated in-route)', () => {
    expect(shouldSkipApiKeyAuth('/api/webhooks/datto')).toBe(true);
    expect(shouldSkipApiKeyAuth('/api/webhooks/datto/')).toBe(true);
  });

  it('allows the Salesbuildr webhook route exactly (X-Alga-Webhook-Secret authenticated in-route)', () => {
    expect(shouldSkipApiKeyAuth('/api/webhooks/salesbuildr')).toBe(true);
    expect(shouldSkipApiKeyAuth('/api/webhooks/salesbuildr/')).toBe(true);
    expect(shouldSkipApiKeyAuth('/api/webhooks/salesbuildrevil')).toBe(false);
    expect(shouldSkipApiKeyAuth('/api/webhooks/salesbuildr/malicious')).toBe(false);
  });

  it('exempts the Datto RMM route exactly, never a prefixed or deeper sibling', () => {
    expect(shouldSkipApiKeyAuth('/api/webhooks/dattoevil')).toBe(false);
    expect(shouldSkipApiKeyAuth('/api/webhooks/datto-extra')).toBe(false);
    expect(shouldSkipApiKeyAuth('/api/webhooks/datto/x')).toBe(false);
    expect(shouldSkipApiKeyAuth('/api/webhooks/datto/malicious')).toBe(false);
  });

  it('keeps sibling RMM + payment webhook routes and unrelated APIs gated', () => {
    expect(shouldSkipApiKeyAuth('/api/webhooks/ninjaone')).toBe(true);
    expect(shouldSkipApiKeyAuth('/api/webhooks/tacticalrmm')).toBe(true);
    expect(shouldSkipApiKeyAuth('/api/webhooks/ai-gateway')).toBe(true);
    expect(shouldSkipApiKeyAuth('/api/webhooks/stripe/payments')).toBe(true);
    expect(shouldSkipApiKeyAuth('/api/webhooks/stripe/payments/0ad8e710-13bc-4e01-a6ca-3f8992978ae8')).toBe(true);
    expect(shouldSkipApiKeyAuth('/api/webhooks/other-provider')).toBe(false);
    expect(shouldSkipApiKeyAuth('/api/instanceinfo')).toBe(false);
  });

  it('still requires an API key for unrelated API routes', () => {
    expect(shouldSkipApiKeyAuth('/api/teams/package/upload')).toBe(false);
    expect(shouldSkipApiKeyAuth('/api/instanceinfo')).toBe(false);
  });

  it('exempts exactly the two co-managed attachment download routes', () => {
    expect(shouldSkipApiKeyAuth('/api/co-management/attachments/abc')).toBe(true);
    expect(shouldSkipApiKeyAuth('/api/client-portal/conversation-attachments/abc')).toBe(true);
    expect(shouldSkipApiKeyAuth('/api/co-management/attachments/x/y')).toBe(false);
    expect(shouldSkipApiKeyAuth('/api/client-portal/conversation-attachments/x/y')).toBe(false);
    expect(shouldSkipApiKeyAuth('/api/co-management/attachments/')).toBe(false);
    expect(shouldSkipApiKeyAuth('/api/co-management/other')).toBe(false);
    expect(shouldSkipApiKeyAuth('/api/co-management/attachments')).toBe(false);
  });
});
