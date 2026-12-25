'use server'

import { withAuth } from '@alga-psa/auth';
import { createTenantKnex, tenantDb, withTransaction } from '@alga-psa/db';
import { readableCallArtifacts } from '../lib/callArtifactAccess';
import { assertMspPermission } from '../lib/authHelpers';

export interface InteractionCallArtifact {
  artifactId: string;
  artifactType: 'recording' | 'transcript' | 'voicemail';
  documentId: string | null;
  fileId: string | null;
  createdDateTime: string | null;
}

export interface InteractionCallArtifactsResult {
  artifacts: InteractionCallArtifact[];
  /** Media exists, but belongs to another client than the interaction now names. */
  withheld: boolean;
}

/**
 * Recording/transcript artifacts of the phone call an interaction was filed
 * from (Teams Phone, 3CX or Yeastar). Empty for interactions that are not
 * calls.
 */
export const getInteractionCallArtifacts = withAuth(async (
  user,
  { tenant },
  interactionId: string,
): Promise<InteractionCallArtifactsResult> => {
  if (!interactionId) {
    throw new Error('Interaction ID is required');
  }

  await assertMspPermission(user, 'interaction', 'read', 'Forbidden');

  const { knex } = await createTenantKnex(tenant);
  let withheld = false;
  const rows = await withTransaction(knex, trx => readableCallArtifacts(trx, tenant, user, { interactionId }, () => { withheld = true; }));

  return {
    withheld,
    artifacts: rows.map((row) => ({
      artifactId: row.artifact_id,
      artifactType: row.artifact_type,
      documentId: row.document_id,
      fileId: row.file_id,
      createdDateTime: row.created_date_time ? new Date(row.created_date_time).toISOString() : null,
    })),
  };
});

export interface InteractionTranscriptResult {
  documentId: string;
  documentName: string;
  text: string;
}

/**
 * Plain text of a call transcript document, for the in-place drawer. The
 * transcript is a block document; its paragraphs are rendered to Markdown.
 */
export const getInteractionTranscript = withAuth(async (
  user,
  { tenant },
  documentId: string,
): Promise<InteractionTranscriptResult | null> => {
  if (!documentId) {
    throw new Error('Document ID is required');
  }
  await assertMspPermission(user, 'interaction', 'read', 'Forbidden');
  await assertMspPermission(user, 'document', 'read', 'Forbidden');

  const { knex } = await createTenantKnex(tenant);
  return withTransaction(knex, async trx => {
    const [artifact] = await readableCallArtifacts(trx, tenant, user, { transcriptId: documentId });
    if (!artifact) return null;
    const block = await tenantDb(trx, tenant).table('document_block_content').where({ document_id: documentId }).first('block_data');
    if (!block) return null;

    const { convertBlockNoteToMarkdown } = await import('@alga-psa/formatting/blocknoteUtils');
    const blockData = typeof block.block_data === 'string' ? JSON.parse(block.block_data) : block.block_data;
    return { documentId, documentName: artifact.documentName ?? '', text: convertBlockNoteToMarkdown(blockData) ?? '' };
  });
});
