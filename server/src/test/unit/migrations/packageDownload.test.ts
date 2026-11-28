import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { packageDownloadStream } from '../../../lib/migrations/packageDownload';

const sealed = (bytes: Buffer) => {
  const directory = mkdtempSync(join(tmpdir(), 'amp-package-download-test-'));
  const path = join(directory, 'export.amp');
  writeFileSync(path, bytes);
  return { path, directory, dispose: () => rm(directory, { recursive: true, force: true }) };
};
const settled = async (check: () => boolean) => { for (let i = 0; i < 100 && !check(); i++) await new Promise(r => setTimeout(r, 10)); };

describe('package download lifecycle', () => {
  it('streams the whole package in chunks and deletes it afterwards', async () => {
    const bytes = Buffer.alloc(300_000, 7), artifact = sealed(bytes);
    const reader = packageDownloadStream(artifact).getReader();
    let total = 0, chunks = 0;
    for (;;) { const part = await reader.read(); if (part.done) break; total += part.value.length; chunks++; }
    expect(total).toBe(bytes.length);
    expect(chunks).toBeGreaterThan(1); // never one whole-package buffer
    await settled(() => !existsSync(artifact.directory));
    expect(existsSync(artifact.directory)).toBe(false);
  });

  it('deletes the package when the client cancels or the request aborts', async () => {
    const cancelled = sealed(Buffer.alloc(300_000, 1));
    const reader = packageDownloadStream(cancelled).getReader();
    await reader.read();
    await reader.cancel();
    await settled(() => !existsSync(cancelled.directory));
    expect(existsSync(cancelled.directory)).toBe(false);

    const aborted = sealed(Buffer.alloc(300_000, 2)), controller = new AbortController();
    packageDownloadStream(aborted, controller.signal);
    controller.abort();
    await settled(() => !existsSync(aborted.directory));
    expect(existsSync(aborted.directory)).toBe(false);
  });
});
