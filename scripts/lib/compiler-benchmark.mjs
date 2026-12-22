import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

function files(directory) {
  return readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile()).map(entry => join(entry.parentPath, entry.name));
}

// Compare logical routes, never filenames containing compiler/build hashes.
// The deliberately changed health response must survive the incremental build.
export function inspectBuild(dist, marker) {
  const read = name => readFileSync(join(dist, name), 'utf8');
  if (!read('BUILD_ID').trim()) throw new Error('Empty build identity');
  const routes = {};
  for (const name of ['app-paths-manifest', 'pages-manifest']) {
    const entries = JSON.parse(read('server/' + name + '.json'));
    if (!entries || Array.isArray(entries) || typeof entries !== 'object') throw new Error('Invalid ' + name);
    for (const output of Object.values(entries)) {
      if (!existsSync(join(dist, 'server', output))) throw new Error('Missing emitted route ' + output);
    }
    routes[name] = Object.keys(entries).sort();
  }
  if (!routes['app-paths-manifest'].includes('/api/health/route')) throw new Error('Missing health route');
  for (const name of ['next-server', 'next-minimal-server']) {
    const trace = JSON.parse(read(name + '.js.nft.json'));
    if (!Array.isArray(trace.files) || !trace.files.length) throw new Error('Missing server dependencies in ' + name);
  }
  const emitted = files(join(dist, 'server')).some(file => file.endsWith('.js') && readFileSync(file, 'utf8').includes(marker));
  return {
    routeCount: Object.values(routes).flat().length,
    routeDigest: createHash('sha256').update(JSON.stringify(routes)).digest('hex'),
    markerPresent: emitted,
  };
}

export function compareBuilds(trials) {
  const order = ['webpack', 'turbopack-cold', 'turbopack-warm', 'turbopack-edit'];
  if (trials.length !== order.length) throw new Error('Incomplete build series');
  for (const [index, trial] of trials.entries()) {
    if (trial.name !== order[index] || trial.revision !== trials[0].revision ||
      trial.edition !== trials[0].edition || trial.routeDigest !== trials[0].routeDigest ||
      trial.markerPresent !== (trial.name === 'turbopack-edit') ||
      !Number.isFinite(trial.seconds) || trial.seconds <= 0) throw new Error('Unmatched compiler evidence for ' + trial.name);
  }
  return { coldDeltaSeconds: trials[0].seconds - trials[1].seconds,
    warmDeltaSeconds: trials[1].seconds - trials[2].seconds, editSeconds: trials[3].seconds };
}
