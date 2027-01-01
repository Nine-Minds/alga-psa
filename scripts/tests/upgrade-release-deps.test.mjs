import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { prepareReleaseNodeModules, releaseMatchesRootLockfile } from '../lib/upgrade-release-deps.mjs';

test('symlinks root node_modules when release package-lock.json matches HEAD', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'upgrade-release-deps-match-'));
  try {
    const rootDir = path.join(tmp, 'root');
    const releaseDir = path.join(tmp, 'release');
    fs.mkdirSync(path.join(rootDir, 'node_modules', 'pkg'), { recursive: true });
    fs.mkdirSync(releaseDir, { recursive: true });
    const lock = JSON.stringify({ lockfileVersion: 3, packages: { '': { dependencies: { pkg: '^1.0.0' } } } });
    fs.writeFileSync(path.join(rootDir, 'package-lock.json'), lock);
    fs.writeFileSync(path.join(releaseDir, 'package-lock.json'), lock);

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
    assert.equal(fs.lstatSync(path.join(releaseDir, 'node_modules')).isSymbolicLink(), true);
    assert.equal(fs.realpathSync(path.join(releaseDir, 'node_modules')), fs.realpathSync(path.join(rootDir, 'node_modules')));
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
