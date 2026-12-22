// Prepares node_modules for the baseline release tree used by upgrade-order smoke.
// Symlinks the candidate's node_modules when package-lock.json is unchanged, and
// installs the baseline release's own lockfile when dependencies differ (e.g. a PR
// removes a package the released code still imports).
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export function releaseMatchesRootLockfile({ releaseDir, rootDir }) {
  const releaseLock = path.join(releaseDir, 'package-lock.json');
  const rootLock = path.join(rootDir, 'package-lock.json');
  if (!fs.existsSync(releaseLock) || !fs.existsSync(rootLock)) return true;
  return fs.readFileSync(releaseLock).equals(fs.readFileSync(rootLock));
}

export function defaultInstallReleaseDeps(releaseDir) {
  execFileSync(
    'npm',
    ['ci', '--ignore-scripts', '--no-audit', '--no-fund', '--prefer-offline'],
    { cwd: releaseDir, stdio: 'inherit', maxBuffer: 1 << 28 },
  );
}

export function prepareReleaseNodeModules({
  releaseDir,
  rootDir,
  install = defaultInstallReleaseDeps,
}) {
  if (releaseMatchesRootLockfile({ releaseDir, rootDir })) {
    fs.symlinkSync(path.join(rootDir, 'node_modules'), path.join(releaseDir, 'node_modules'));
    return { mode: 'symlink' };
  }
  install(releaseDir);
  return { mode: 'install' };
}
