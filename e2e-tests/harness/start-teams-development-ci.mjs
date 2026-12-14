import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { APP_SECRET_FILES } from './init-worker-test-state.mjs';

// This entrypoint is only used by the isolated development browser lane.
export function createTeamsSecretStore(sharedStore, temporaryDirectory = tmpdir()) {
  const store = mkdtempSync(join(temporaryDirectory, 'alga-teams-secrets-'));
  // The development server runs as root. The shared CI store belongs to the
  // production container's UID, which the filesystem provider rejects for writes.
  // Copy only the synthetic app secrets so this lane starts with no tenant secrets.
  for (const name of [...APP_SECRET_FILES, 'DB_PASSWORD_ADMIN']) {
    writeFileSync(join(store, name), readFileSync(join(sharedStore, name)), { mode: 0o600, flag: 'wx' });
  }
  return store;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.env.NODE_ENV !== 'development' || process.env.TEAMS_EMULATOR_MODE !== 'true') {
    throw new Error('Teams development entrypoint requires explicit development configuration');
  }
  const env = { ...process.env };
  for (const [key, filename] of [['NEXTAUTH_SECRET', 'nextauth_secret'], ['DB_PASSWORD_SERVER', 'db_password_server']]) {
    if (!env[key]) env[key] = readFileSync(`/run/secrets/${filename}`, 'utf8').trim();
    if (!env[key]) throw new Error(`Missing ${key} for isolated development app`);
  }
  if (!env.SECRET_FS_BASE_PATH) throw new Error('Missing shared synthetic app secret store');
  env.SECRET_FS_BASE_PATH = createTeamsSecretStore(env.SECRET_FS_BASE_PATH);
  env.DATABASE_URL = `postgresql://${encodeURIComponent(env.DB_USER_SERVER || 'app_user')}:${encodeURIComponent(env.DB_PASSWORD_SERVER)}@${env.DB_HOST}:${env.DB_PORT}/${env.DB_NAME_SERVER}`;
  // Next 16 starts Turbopack by default. Disable source maps to limit the
  // large development graph's memory use. Browser traces remain available.
  const child = spawn(process.execPath, ['/app/node_modules/next/dist/bin/next', 'dev', '--disable-source-maps', '-p', '3000'], {
    cwd: '/app/server', env, stdio: 'inherit',
  });
  for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => child.kill(signal));
  child.on('error', () => { console.error('Cannot start Teams development server'); process.exitCode = 1; });
  child.on('exit', (code, signal) => { process.exitCode = code ?? (signal ? 1 : 0); });
}
