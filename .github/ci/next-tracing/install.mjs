// Only the disposable compiler changes. Deployment and runtime dependencies
// are installed separately by the production Dockerfiles.
import assert from 'node:assert/strict';
import { readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { prepare } from './prepare.mjs';

const root = process.cwd();
assert.equal(process.env.BUILD_RUNNER, 'github-hosted');
assert.equal(process.env.IMAGE_TRANSPORT, 'registry');
assert.equal(realpathSync(process.env.GITHUB_WORKSPACE), root);
const files = prepare(root);
if (files) {
  for (const { path, stock, candidate } of Object.values(files)) {
    assert.equal(realpathSync(path), path);
    assert.deepEqual(readFileSync(path), stock);
    writeFileSync(path + '.prepared', candidate, { flag: 'wx' });
    renameSync(path + '.prepared', path);
    assert.deepEqual(readFileSync(path), candidate);
  }
  console.log('Using verified Next 16.4.6 trace optimizations');
} else {
  console.warn('::warning::Unreviewed Next version, using stock tracing');
}
