import { LIMITS } from '../limits';
import { type AttachmentProducer } from '../types';
import { textUnitList } from './textUnits';
import { assertZipInflatedWithin } from './zipInflatedSize';
import { resolveWorkerFile, runInChildProcess, type ProcessLimits } from './sandboxedProcess';

export const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

export const DOCX_WORKER_LIMITS: ProcessLimits = {
  maxOldGenerationMb: LIMITS.docxWorkerMaxOldGenerationMb,
  maxSemiSpaceMb: LIMITS.docxWorkerMaxSemiSpaceMb,
  timeoutMs: LIMITS.docxWorkerTimeoutMs,
  maxConcurrent: LIMITS.docxWorkerMaxConcurrent,
  queueWaitMs: LIMITS.docxWorkerQueueWaitMs,
};

interface DocxConversion {
  markdown: string;
  images: number;
}

const validate = (m: unknown): DocxConversion | { error: string } | null => {
  if (!m || typeof m !== 'object') return null;
  const r = m as Record<string, unknown>;
  if (r.ok === true && typeof r.markdown === 'string' && typeof r.images === 'number' && Number.isInteger(r.images) && r.images >= 0) {
    return { markdown: r.markdown, images: r.images };
  }
  if (r.ok === false && typeof r.message === 'string') return { error: r.message };
  return null;
};

/** Mammoth + Markdown conversion in an isolated child process; a runaway document costs the worker, never the server. */
export function convertDocxInWorker(bytes: Buffer, limits: ProcessLimits = DOCX_WORKER_LIMITS): Promise<DocxConversion> {
  // Copy: the child gets its own bytes and the caller's buffer stays valid.
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return runInChildProcess(resolveWorkerFile(), { bytes: copy }, limits, validate, 'unreadable_docx');
}

export function createDocxProducer(limits: ProcessLimits = DOCX_WORKER_LIMITS): AttachmentProducer {
  return {
    name: 'docx',
    accepts: [DOCX_MIME],
    maxBytes: LIMITS.maxDocxBytes,
    async units(_source, bytes, ctx) {
      // Before any worker starts: a small zip can inflate to gigabytes. Throws ProducerUnreadable (-> fallback).
      await assertZipInflatedWithin(bytes, LIMITS.maxDocxInflatedBytes, LIMITS.maxDocxXmlInflatedBytes);
      const { markdown, images } = await convertDocxInWorker(bytes, limits);
      const notes = images > 0 ? [`${images} embedded image${images === 1 ? '' : 's'} not included`] : [];
      return textUnitList(markdown, ctx, 'DOCX as Markdown', { extraNotes: notes });
    },
  };
}

export const docxProducer: AttachmentProducer = createDocxProducer();
