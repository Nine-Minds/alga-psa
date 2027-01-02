import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { prepareReleaseNodeModules, releaseMatchesRootLockfile } from '../lib/upgrade-release-deps.mjs';

// Candidate checkout with third-party packages and npm workspace links, plus a
// release tree with the same lockfile.
function matchingTrees(tmp) {
  const rootDir = path.join(tmp, 'root');
  const releaseDir = path.join(tmp, 'release');
  const modules = path.join(rootDir, 'node_modules');
  const workspaces = {
    server: 'server',
    '@alga-psa/auth': 'packages/auth',
    '@ee/lib': 'packages/ee-lib',
  };
  for (const name of ['pkg', '@scope/dep', '@alga-psa/published', '.bin']) {
    fs.mkdirSync(path.join(modules, name), { recursive: true });
  }
  for (const [name, dir] of Object.entries(workspaces)) {
    fs.mkdirSync(path.join(rootDir, dir), { recursive: true });
    fs.mkdirSync(path.join(releaseDir, dir), { recursive: true });
    const link = path.join(modules, name);
    fs.mkdirSync(path.dirname(link), { recursive: true });
    fs.symlinkSync(path.relative(path.dirname(link), path.join(rootDir, dir)), link);
  }
  const lock = JSON.stringify({ lockfileVersion: 3, packages: { '': { dependencies: { pkg: '^1.0.0' } } } });
  fs.writeFileSync(path.join(rootDir, 'package-lock.json'), lock);
  fs.writeFileSync(path.join(releaseDir, 'package-lock.json'), lock);
  return { rootDir, releaseDir, workspaces };
}

const resolved = (dir, name) => fs.realpathSync(path.join(dir, 'node_modules', name));

test('matching lockfiles: third-party from the candidate, workspaces from the release tree', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'upgrade-release-deps-match-'));
  try {
    const { rootDir, releaseDir, workspaces } = matchingTrees(tmp);

    let installCalls = 0;
    const result = prepareReleaseNodeModules({
      releaseDir,
      rootDir,
      install: () => {
        installCalls += 1;
      },
    });

    assert.equal(result.mode, 'symlink');
    assert.equal(installCalls, 0);
    // An @alga-psa name alone does not make a package a workspace.
    for (const name of ['pkg', '@scope/dep', '@alga-psa/published', '.bin']) {
      assert.equal(resolved(releaseDir, name), resolved(rootDir, name), name);
    }
    for (const [name, dir] of Object.entries(workspaces)) {
      assert.equal(resolved(releaseDir, name), fs.realpathSync(path.join(releaseDir, dir)), name);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('matching lockfiles: a workspace missing from the release tree is an error', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'upgrade-release-deps-missing-'));
  try {
    const { rootDir, releaseDir } = matchingTrees(tmp);
    fs.rmSync(path.join(releaseDir, 'packages/auth'), { recursive: true });

    assert.throws(
      () => prepareReleaseNodeModules({ releaseDir, rootDir }),
      /packages\/auth, which the baseline release tree does not contain/,
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('installs release dependencies when baseline package-lock.json differs from HEAD (e.g. removed package)', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'upgrade-release-deps-diff-'));
  try {
    const rootDir = path.join(tmp, 'root');
    const releaseDir = path.join(tmp, 'release');
    fs.mkdirSync(path.join(rootDir, 'node_modules'), { recursive: true });
    fs.mkdirSync(releaseDir, { recursive: true });
    fs.writeFileSync(
      path.join(releaseDir, 'package-lock.json'),
      JSON.stringify({ lockfileVersion: 3, packages: { 'node_modules/@radix-ui/themes': { version: '3.2.0' } } }),
    );
    fs.writeFileSync(
      path.join(rootDir, 'package-lock.json'),
      JSON.stringify({ lockfileVersion: 3, packages: {} }),
    );

    assert.equal(releaseMatchesRootLockfile({ releaseDir, rootDir }), false);

    const installedDirs = [];
    const result = prepareReleaseNodeModules({
      releaseDir,
      rootDir,
      install: (dir) => {
        installedDirs.push(dir);
        fs.mkdirSync(path.join(dir, 'node_modules', '@radix-ui', 'themes'), { recursive: true });
      },
    });

    assert.equal(result.mode, 'install');
    assert.deepEqual(installedDirs, [releaseDir]);
    assert.equal(fs.lstatSync(path.join(releaseDir, 'node_modules')).isSymbolicLink(), false);
    assert.equal(fs.existsSync(path.join(releaseDir, 'node_modules', '@radix-ui', 'themes')), true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
