"""Local experiment only. No cross-run archive or remote trust decisions."""
import hashlib
import json
import os
from pathlib import Path
import shutil
import stat
import subprocess
import sys

FILES = {'package.json', 'package-lock.json', 'npm-shrinkwrap.json', '.npmrc', 'binding.gyp',
         '.node-version', '.nvmrc'}
HOOKS = {'scripts/postinstall-patches.cjs', 'scripts/lib/patch-next-flight-debug.cjs',
         'scripts/producer-fixture.py', 'scripts/benchmark-producer.sh', 'scripts/benchmark-combined.mjs',
         '.github/workflows/ci-build-experiments.yml'}

def package_bins(directory):
    manifest = directory / 'package.json'
    if manifest.is_symlink() or not manifest.is_file():
        raise ValueError('Invalid linked package manifest')
    pkg = json.loads(manifest.read_bytes())
    if pkg.get('directories', {}).get('bin'):
        raise ValueError('Directory-based bin discovery requires a full install')
    entries = pkg.get('bin', {})
    if isinstance(entries, str):
        entries = [entries]
    elif isinstance(entries, dict):
        entries = list(entries.values())
    if not isinstance(entries, list):
        raise ValueError('Invalid workspace binary list')
    # npm only creates .bin entries when the target exists at install time.
    # A generated dist/ target may legitimately be absent on a clean checkout.
    for rel in entries:
        p = directory / rel
        if Path(rel).is_absolute() or '..' in Path(rel).parts or p.resolve() != p:
            raise ValueError('Nonportable workspace binary')
        if p.exists():
            if not p.is_file():
                raise ValueError('Expected a regular workspace binary')
            yield p

def relative_inputs(root):
    bins = set(package_bins(root))
    for name, entry in json.loads((root/'package-lock.json').read_text())['packages'].items():
        if entry.get('link'):
            target = root / entry['resolved']
            if not target.is_relative_to(root) or target.resolve() != target:
                raise ValueError('Invalid workspace link target')
            bins.update(package_bins(target))
    for base, dirs, files in os.walk(root):
        dirs[:] = [d for d in dirs if d not in ('.git', 'node_modules')]
        # Unrelated checked-in links (e.g. appliance overlay) aren't installer inputs.
        # Never follow linked directories when projecting sources.
        dirs[:] = [d for d in dirs if not Path(base,d).is_symlink()]
        for name in files:
            p = Path(base, name)
            rel = p.relative_to(root).as_posix()
            if (p in bins or name in FILES or name.startswith(('.puppeteerrc', 'puppeteer.config.')) or
                    rel in HOOKS or rel.startswith('patches/')):
                if p.is_symlink() or not p.is_file():
                    raise ValueError('Non-regular dependency input')
                yield rel

def environment():
    platform = json.loads(subprocess.check_output(['node', '-p',
        'JSON.stringify([process.platform,process.arch,process.report.getReport().header.glibcVersionRuntime])']))
    return dict(platform=platform, node=subprocess.check_output(['node','--version'],text=True).strip(),
                npm=subprocess.check_output(['npm','--version'],text=True).strip(),
                image=[os.environ['ImageOS'],os.environ['ImageVersion']],
                install=['npm','install','--include=optional','--prefer-offline'])

def key(root, env):
    files = []
    for rel in sorted(relative_inputs(root)):
        p = root / rel
        files.append([rel, stat.S_IMODE(p.stat().st_mode), hashlib.sha256(p.read_bytes()).hexdigest()])
    return hashlib.sha256(json.dumps([env,files],sort_keys=True).encode()).hexdigest()

def project(src, dst):
    for rel in relative_inputs(src):
        (dst / rel).parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(src / rel, dst / rel)

def challenge(root, baseline, env):
    def check(value, reason, expected=False):
        if (value == baseline) != expected:
            raise ValueError('Unexpected eligibility for ' + reason)
        print(json.dumps(dict(challenge=reason, eligible=expected)))
    check(key(root, env), 'projected checkout', True)
    for k in env:
        check(key(root, dict(env, **{k:'changed'})), k)
    for name in ['package-lock.json','package.json','packages/core/package.json','.npmrc',
                 'scripts/postinstall-patches.cjs','scripts/lib/patch-next-flight-debug.cjs',
                 'patches/next+16.4.6.patch','packages/migration-cli/bin/alga-migrate.mjs',
                 'server/src/app/api/health/route.ts']:
        p = root / name
        old = p.read_bytes()
        try:
            p.write_bytes(old+b'\n')
            check(key(root,env), name, name.endswith('.ts'))
        finally:
            p.write_bytes(old)
    cli = root / 'packages/migration-cli/bin/alga-migrate.mjs'
    saved = cli.with_suffix('.saved')
    cli.rename(saved)
    check(key(root, env), 'absent workspace binary')
    cli.symlink_to(saved.name)
    try:
        key(root,env)
    except ValueError:
        print(json.dumps(dict(challenge='linked workspace binary', eligible=False)))
    else:
        raise ValueError('Redirected workspace binary accepted')
    cli.unlink()
    saved.rename(cli)
    # Only the fixture copy changes. The installed directory must never be reused
    # when a new local manifest appears or a manifest becomes a link.
    p = root / 'packages' / 'fixture-package' / 'package.json'
    p.parent.mkdir()
    p.write_text('{}')
    check(key(root,env), 'added workspace')
    p.rename(p.with_suffix('.saved'))
    p.symlink_to('../core/package.json')
    try:
        key(root,env)
    except ValueError:
        print(json.dumps(dict(challenge='manifest symlink', eligible=False)))
    else:
        raise ValueError('Linked manifest accepted')

def dependency_entries(directory, included):
    with os.scandir(directory) as entries:
        for entry in entries:
            active = included or entry.name == 'node_modules'
            if active:
                yield entry
            if entry.is_dir(follow_symlinks=False):
                yield from dependency_entries(entry.path, active)

def validate_links(root):
    count = 0
    for prefix in ['repo','home/.cache/puppeteer']:
        subtree = root / prefix
        if not subtree.is_dir() or subtree.is_symlink():
            raise ValueError('Missing local dependency tree')
        for entry in dependency_entries(subtree, prefix != 'repo'):
            if not entry.is_symlink():
                continue
            p = Path(entry.path)
            count += 1
            if p.readlink().is_absolute() or not p.resolve().is_relative_to(subtree):
                raise ValueError('Nonportable link: ' + str(p.relative_to(root)))
    if count == 0:
        raise ValueError('No workspace links found')
    print(json.dumps(dict(links=count)))

def inventory(root):
    def describe(path):
        info = path.lstat()
        mode = info.st_mode
        if stat.S_ISLNK(mode):
            return mode, os.readlink(path)
        if stat.S_ISREG(mode):
            with path.open('rb') as fd:
                return mode, hashlib.file_digest(fd,'sha256').digest()
        if stat.S_ISDIR(mode):
            return mode, None
        raise ValueError('Unexpected dependency file type')
    result = {'repo/package-lock.json': describe(root/'repo/package-lock.json')}
    for prefix in ['repo','home/.cache/puppeteer']:
        for entry in dependency_entries(root / prefix, prefix != 'repo'):
            p = Path(entry.path)
            result[p.relative_to(root).as_posix()] = describe(p)
    return result

def compare(producer, control):
    left, right = inventory(producer), inventory(control)
    differences = {}
    for name in sorted(left.keys() | right.keys()):
        if name not in left:
            reason = 'control only'
        elif name not in right:
            reason = 'projection only'
        elif left[name][0] != right[name][0]:
            reason = 'mode'
        elif left[name][1] != right[name][1]:
            reason = 'content or link'
        else:
            continue
        group = differences.setdefault(reason, dict(count=0, examples=[]))
        group['count'] += 1
        if group['count'] <= 10:
            group['examples'].append(name)
    print(json.dumps(dict(differences=differences)))

if __name__ == '__main__':
    mode = sys.argv[1]
    root = Path(sys.argv[2]).resolve()
    if mode == 'project':
        dest = Path(sys.argv[3]).resolve()
        env = environment()
        original = key(root,env)
        project(root,dest)
        if key(dest,env)!=original:
            raise ValueError('Projection changed install inputs')
        print(original)
    elif mode == 'challenge':
        challenge(root,sys.argv[3],environment())
    elif mode == 'key':
        print(key(root,environment()))
    elif mode == 'links':
        validate_links(root)
    elif mode == 'compare':
        compare(root, Path(sys.argv[3]).resolve())
    else:
        raise ValueError(mode)
