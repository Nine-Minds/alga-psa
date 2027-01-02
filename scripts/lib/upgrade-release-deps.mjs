// Prepares node_modules for the baseline release tree used by upgrade-order smoke.
// When package-lock.json is unchanged, reuses the candidate's installed third-party
// packages but links workspace packages to the release tree's own sources. When
// dependencies differ (e.g. a PR removes a package the released code still
// imports), installs the baseline release's own lockfile.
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

// Root node_modules links that lead to a repo directory outside node_modules are
// npm workspaces. Returns that directory relative to the repo root, else null.
function workspacePath(entry, rootRealDir) {
  if (!fs.lstatSync(entry).isSymbolicLink()) return null;
  const target = path.relative(rootRealDir, fs.realpathSync(entry));
  const segments = target.split(path.sep);
  if (segments[0] === '..' || segments.includes('node_modules')) return null;
  return target;
}

function linkNodeModules({ from, to, rootRealDir, releaseDir }) {
  fs.mkdirSync(to);
  for (const name of fs.readdirSync(from)) {
    const source = path.join(from, name);
    const destination = path.join(to, name);
    // Scope directories hold a mix of workspace and third-party packages.
    if (name.startsWith('@') && !fs.lstatSync(source).isSymbolicLink()) {
      linkNodeModules({ from: source, to: destination, rootRealDir, releaseDir });
      continue;
    }
    const workspace = workspacePath(source, rootRealDir);
    if (workspace === null) {
      fs.symlinkSync(source, destination);
      continue;
    }
    const target = path.join(releaseDir, workspace);
    if (!fs.existsSync(target)) {
      throw new Error(`workspace link ${source} resolves to ${workspace}, which the baseline release tree does not contain`);
    }
    fs.symlinkSync(target, destination);
  }
}

export function prepareReleaseNodeModules({
  releaseDir,
  rootDir,
  install = defaultInstallReleaseDeps,
}) {
  if (releaseMatchesRootLockfile({ releaseDir, rootDir })) {
    linkNodeModules({
      from: path.join(rootDir, 'node_modules'),
      to: path.join(releaseDir, 'node_modules'),
      rootRealDir: fs.realpathSync(rootDir),
      releaseDir,
    });
    return { mode: 'symlink' };
  }
  install(releaseDir);
  return { mode: 'install' };
}
