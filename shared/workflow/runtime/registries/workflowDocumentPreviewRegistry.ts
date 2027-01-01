/**
 * Registration seam for the document preview generator: shared/ cannot import @alga-psa/documents.
 * The API server and the workflow worker register it at startup.
 */
export type WorkflowDocumentPreviewGenerator = (documentId: string) => Promise<unknown>;

declare global {
  // eslint-disable-next-line no-var
  var __algaWorkflowDocumentPreviewGenerator: WorkflowDocumentPreviewGenerator | null | undefined;
}

export function registerWorkflowDocumentPreviewGenerator(generate: WorkflowDocumentPreviewGenerator | null): void {
  globalThis.__algaWorkflowDocumentPreviewGenerator = generate;
}

export function getWorkflowDocumentPreviewGenerator(): WorkflowDocumentPreviewGenerator {
  if (!globalThis.__algaWorkflowDocumentPreviewGenerator) {
    throw new Error('Workflow document preview generator not registered. Ensure registerWorkflowDocumentPreviewGenerator() is called at app startup.');
  }
  return globalThis.__algaWorkflowDocumentPreviewGenerator;
}
