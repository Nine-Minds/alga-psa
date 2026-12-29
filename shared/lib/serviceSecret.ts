import { readFileSync } from 'node:fs';

export function readServiceSecret(name: 'COLLAB_PERSIST_API_KEY' | 'HOCUSPOCUS_JWT_SECRET' | 'RUNNER_SERVICE_TOKEN'): string | undefined {
  const environment = process.env[name]?.trim();
  if (environment) return environment;

  try {
    return readFileSync(`/run/secrets/${name.toLowerCase()}`, 'utf8').trim() || undefined;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return undefined;
  }
}

export function getRunnerServiceToken(): string | undefined {
  const token = readServiceSecret('RUNNER_SERVICE_TOKEN');
  return token && !['local-runner-key', 'changeme', 'change-me', 'secret'].includes(token) ? token : undefined;
}
