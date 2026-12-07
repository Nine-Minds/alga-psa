#!/usr/bin/env node
// Fails when a package.json override for a direct dependency spells out a
// version range instead of referencing the dependency with "$<name>".
//
// npm requires an override for a direct dependency to match that dependency's
// spec exactly, otherwise install aborts with EOVERRIDE. A copied range drifts
// the moment anything bumps the direct dependency alone, e.g. the CI build's
// `npm install --include=optional sharp` rewrote `sharp` to ^0.35.6 while the
// override stayed ^0.35.5, and every EE image build failed. "$<name>" always
// resolves to the direct dependency's own spec, so it cannot drift.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const manifests = execFileSync('git', ['ls-files', '-z', '--', '*package.json', 'package.json'], {
  encoding: 'utf8',
})
  .split('\0')
  .filter((file) => file && !file.includes('node_modules/'));

const offenders = [];
for (const file of manifests) {
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    continue;
  }
  const direct = {
    ...manifest.optionalDependencies,
    ...manifest.devDependencies,
    ...manifest.dependencies,
  };
  for (const [name, spec] of Object.entries(manifest.overrides ?? {})) {
    if (typeof spec === 'string' && !spec.startsWith('$') && name in direct) {
      offenders.push(`${file}: overrides.${name} is "${spec}" (direct dependency "${direct[name]}")`);
    }
  }
}

if (offenders.length > 0) {
  console.error('ERROR: overrides for direct dependencies must reference them as "$<name>".');
  for (const offender of offenders) console.error(`- ${offender}`);
  console.error('');
  console.error('Fix: set each listed override to "$<name>" and keep the range on the dependency itself.');
  process.exit(1);
}
