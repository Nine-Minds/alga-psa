import { expect, it, vi } from 'vitest';
import type { IDocument, PreviewResponse } from '@alga-psa/types';
import { DocumentHandlerRegistry } from './DocumentHandlerRegistry';

it('shares concurrent preview generation by tenant and document, including a failed attempt', async () => {
  const registry = DocumentHandlerRegistry.getInstance();
  const document = { document_id: 'one', mime_type: 'text/plain' } as IDocument;
  let rejectPending!: (error: Error) => void;
  const pending = new Promise<PreviewResponse>((_, reject) => { rejectPending = reject; });
  const generate = vi.spyOn(registry.getHandler(document), 'generatePreview')
    .mockReturnValueOnce(pending)
    .mockResolvedValue({ success: false, error: 'No preview' });

  try {
    const first = registry.generatePreview(document, 'tenant-a', {});
    const joined = registry.generatePreview(document, 'tenant-a', {});
    const otherTenant = registry.generatePreview(document, 'tenant-b', {});
    expect(generate).toHaveBeenCalledTimes(2);
    rejectPending(new Error('Preview unavailable'));
    expect(await first).toEqual(await joined);
    expect(await otherTenant).toEqual({ success: false, error: 'No preview' });
    await registry.generatePreview(document, 'tenant-a', {});
    expect(generate).toHaveBeenCalledTimes(3);
  } finally {
    generate.mockRestore();
  }
});
