import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

/**
 * S4 (F013): every code path that writes `documents` or `document_folders` visibility stores the audience pair through
 * the one helper (`audienceColumns` / `visibilityAudienceColumns` / a resolver that returns them). The types make a
 * typed writer fail to compile when it writes `is_client_visible` by hand (`DocumentInsert`, `DocumentUpdate`,
 * `DocumentFolderInsert` omit the column); this scan covers the writers that go through an untyped query builder.
 */
const root = resolve(__dirname, '../../../..');
const WRITERS = [
  'packages/documents/src/lib/createDocumentFromCommittedFile.ts',
  'packages/documents/src/actions/documentActions.ts',
  'packages/documents/src/actions/documentBlockContentActions.ts',
  'packages/documents/src/lib/entityImageService.ts',
  'packages/documents/src/lib/inlineImageFiling.ts',
  'packages/documents/src/lib/withPrivateDocumentUploads.ts',
  'packages/storage/src/entityImageService.ts',
  'packages/block-content/src/actions/blockContentActions.ts',
  'packages/client-portal/src/actions/client-portal-actions/client-project-details.ts',
  'packages/clients/src/lib/onlineMeetingArtifactCapture.ts',
  'packages/telephony/src/lib/callArtifactDocuments.ts',
  'packages/telephony/src/services/voicemail.ts',
  'packages/billing/src/services/pdfGenerationService.ts',
  'packages/billing/src/services/checkoutAcceptanceReceiptService.ts',
  'packages/assets/src/actions/assetNoteActions.ts',
  'packages/jobs/src/lib/migrations/apply/documentFolders.ts',
  'packages/jobs/src/lib/migrations/apply/entityAppliers.ts',
  'packages/jobs/src/lib/migrations/apply/MigrationDomainApplier.ts',
  'packages/integrations/src/actions/email-actions/emailActions.ts',
  'shared/services/email/processInboundEmailArtifacts.ts',
  'shared/workflow/actions/emailWorkflowActions.ts',
  'shared/workflow/runtime/actions/businessOperations/shared.ts',
  'shared/models/kbArticleModel.ts',
  'shared/lib/taskDescriptionUploadSession.ts',
  'server/src/lib/api/services/KbArticleService.ts',
  'server/src/lib/api/services/documents/attachDocument.ts',
  'server/src/lib/jobs/handlers/invoiceZipHandler.ts',
];
const HELPERS = /audienceColumns|visibilityAudienceColumns|resolveToggleAudience|resolveWriterAudience|resolveAudienceForAuthor|resolveInboundDocumentAudience|\.columns\b/;
// A visibility column set from a literal or a bare variable in a row being written. Reads such as `row.is_client_visible` do not match.
const HAND_WRITTEN = /is_client_visible\s*:\s*(true|false|[A-Za-z_]+)\s*[,}]?\s*$/;

describe('document and folder writers store an audience', () => {
  for (const file of WRITERS) {
    it(`${file} goes through the audience helper and never writes is_client_visible by hand`, () => {
      const source = readFileSync(resolve(root, file), 'utf8');
      expect(source).toMatch(HELPERS);
      const handWritten = source.split('\n').filter(line => !/^\s*(\/\/|\*)/.test(line) && HAND_WRITTEN.test(line));
      expect(handWritten).toEqual([]);
    });
  }
});
