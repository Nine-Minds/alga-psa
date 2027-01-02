import { createReadStream, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import * as tar from 'tar';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const sendMock = vi.hoisted(() => vi.fn());
vi.mock('@aws-sdk/client-s3', () => ({
  S3Client: class {
    send = sendMock;
  },
  GetObjectCommand: class {
    constructor(public input: unknown) {}
  },
}));

import { extractSubtree } from '../../../lib/extensions/bundles';

describe('extractSubtree', () => {
  let root: string;
  let dest: string;

  beforeEach(async () => {
    vi.stubEnv('EXT_BUNDLE_STORE_URL', 'http://bundles.test/alga-extensions');
    sendMock.mockReset();
    root = mkdtempSync(join(tmpdir(), 'bundle-extract-'));
    dest = join(root, 'out');
    mkdirSync(join(root, 'ui/js'), { recursive: true });
    mkdirSync(join(root, 'ui-other'));
    writeFileSync(join(root, 'ui/index.html'), '<html></html>');
    writeFileSync(join(root, 'ui/js/app.js'), 'app');
    writeFileSync(join(root, 'ui-other/skip.txt'), 'skip');
    writeFileSync(join(root, 'manifest.json'), '{}');
    await tar.c({ gzip: true, file: join(root, 'bundle.tar.gz'), cwd: root }, ['ui', 'ui-other', 'manifest.json']);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  it('extracts only the requested subtree and strips its segment', async () => {
    sendMock.mockResolvedValue({ Body: createReadStream(join(root, 'bundle.tar.gz')) });

    await extractSubtree('sha256:abc', 'ui', dest);

    expect(sendMock.mock.calls[0][0].input).toEqual({ Bucket: 'alga-extensions', Key: 'sha256/abc/bundle.tar.gz' });
    expect(readFileSync(join(dest, 'index.html'), 'utf8')).toBe('<html></html>');
    expect(readFileSync(join(dest, 'js/app.js'), 'utf8')).toBe('app');
    expect(existsSync(join(dest, 'skip.txt'))).toBe(false);
    expect(existsSync(join(dest, 'manifest.json'))).toBe(false);
    await vi.waitFor(() => expect(existsSync(join(dest, '.ok'))).toBe(true));
  });

  it('rejects when the bundle is truncated', async () => {
    const bundle = readFileSync(join(root, 'bundle.tar.gz'));
    sendMock.mockResolvedValue({ Body: Readable.from([bundle.subarray(0, bundle.length / 2)]) });

    await expect(extractSubtree('sha256:abc', 'ui', dest)).rejects.toThrow();
    expect(existsSync(join(dest, '.ok'))).toBe(false);
  });

  it('rejects when the download fails part way', async () => {
    const bundle = readFileSync(join(root, 'bundle.tar.gz'));
    sendMock.mockResolvedValue({
      Body: Readable.from(
        (async function* () {
          yield bundle.subarray(0, 64);
          throw new Error('connection reset');
        })(),
      ),
    });

    await expect(extractSubtree('sha256:abc', 'ui', dest)).rejects.toThrow('connection reset');
    expect(existsSync(join(dest, '.ok'))).toBe(false);
  });
});
