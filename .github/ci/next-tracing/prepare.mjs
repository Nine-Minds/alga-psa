import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

export const plugin = 'build/webpack/plugins/next-trace-entrypoints-plugin.js';
export const collector = 'build/collect-build-traces.js';
const inputs = {
  [plugin]: '5c66b8c1b0046fd4dac2ce5580776c1c62c3579a0cb73780a7eeef9ce87640f9',
  [collector]: 'bb009f03e0137f8aa3c27066b977b905003f686bad309220d78058d77ff9e5ae',
  'build/index.js': '703b238e7059508ee0a952c5de4242e02affcae8ab2a14b2bbb04c2398779a2d',
  'compiled/@vercel/nft/index.js': 'e436d398b2263fb87a2d8ee3d9dab8db2544c684ba9bc1c0d4ab4e67acbab207',
  'compiled/webpack/bundle5.js': '1a8627c55931e3486fc71af9cf2d7de1f0ccf34d6011607fe05ed5404f3b77b9',
};
const outputs = {
  [plugin]: 'aff6238ebf0fe79087b5ed76d33e0b84b48706e5e072fe964e30d59631fd1a4c',
  [collector]: '499c7b2606f88c10a18465460d2d6f96dfab572d3116daa48e04284f3cf2a87e',
};
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const dist = 'node_modules/next/dist';

// Only prepare the reviewed compiler. A change of version uses stock Next.
// A mismatch within the pinned build is an error. Never modify the install
// while applying or verifying a patch.
export function prepare(root) {
  const version = JSON.parse(readFileSync(join(root, 'node_modules/next/package.json'))).version;
  if (version !== '16.4.6') return null;
  const patch = readFileSync(new URL('./16.4.6.patch', import.meta.url));
  if (digest(patch) !== '70594e497db858531bdf7f08dec582a01ead399737b16ca5251750f5b8887cc7') {
    throw new Error('Unverified Next trace patch');
  }
  const scratch = mkdtempSync(join(tmpdir(), 'next-tracing-'));
  try {
    const builds = {};
    for (const [file, hash] of Object.entries(inputs)) {
      const path = join(root, dist, file);
      const stock = readFileSync(path);
      if (digest(stock) !== hash) throw new Error('Unexpected Next compiler input ' + file);
      if (Object.hasOwn(outputs, file)) {
        const copy = join(scratch, dist, file);
        mkdirSync(dirname(copy), { recursive: true });
        writeFileSync(copy, stock);
        builds[file] = { path, stock };
      }
    }
    execFileSync('git', ['apply', '--whitespace=error', '-'], { cwd: scratch, input: patch });
    for (const [file, hash] of Object.entries(outputs)) {
      const candidate = readFileSync(join(scratch, dist, file));
      if (digest(candidate) !== hash) throw new Error('Unexpected Next compiler output ' + file);
      builds[file].candidate = candidate;
    }
    return builds;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
