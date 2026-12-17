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
         'scripts/producer-fixture.py', 'scripts/benchmark-producer.sh',
         '.github/workflows/ci-build-experiments.yml'}

def relative_inputs(root):
    for name, entry in json.loads((root/'package-lock.json').read_text())['packages'].items():
        if entry.get('link'):
            target = root / entry['resolved']
            if not target.is_relative_to(root) or target.resolve() != target:
                raise ValueError('Invalid workspace link target')
    for base, dirs, files in os.walk(root):
        dirs[:] = [d for d in dirs if d not in ('.git', 'node_modules')]
        # Unrelated checked-in links (e.g. appliance overlay) aren't installer inputs.
        # Never follow linked directories when projecting sources.
        dirs[:] = [d for d in dirs if not Path(base,d).is_symlink()]
        for name in files:
            p = Path(base, name)
            rel = p.relative_to(root).as_posix()
            if (name in FILES or name.startswith(('.puppeteerrc', 'puppeteer.config.')) or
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
                 'patches/next+16.4.6.patch','server/src/app/api/health/route.ts']:
        p = root / name
        old = p.read_bytes()
        try:
            p.write_bytes(old+b'\n')
            check(key(root,env), name, name.endswith('.ts'))
        finally:
            p.write_bytes(old)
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

def validate_links(root):
    count = 0
    for prefix in ['repo','home/.cache/puppeteer']:
        subtree = root / prefix
        if not subtree.is_dir() or subtree.is_symlink():
            raise ValueError('Missing local dependency tree')
        for base,dirs,files in os.walk(subtree):
            for name in dirs+files:
                p = Path(base,name)
                if prefix == 'repo' and 'node_modules' not in p.relative_to(root).parts:
                    continue
                if not p.is_symlink():
                    continue
                count += 1
                if p.readlink().is_absolute() or not p.resolve().is_relative_to(subtree):
                    raise ValueError('Nonportable link: ' + str(p.relative_to(root)))
    if count == 0:
        raise ValueError('No workspace links found')
    print(json.dumps(dict(links=count)))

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
    else:
        raise ValueError(mode)
