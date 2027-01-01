// The CE and EE email-service images are chosen by Dockerfile, not by a build
// argument. These guards hold the two files together and check that every
// Compose stack pairs the Dockerfile (or image) with the matching EDITION.
//
// Pure node:test. Renders stacks with `docker compose config`, which needs
// neither secrets nor images.
//
// Run: node --test scripts/tests/email-service-images.test.mjs

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { browserArtifactServices } from '../lib/browser-artifact-manifest.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const CE_DOCKERFILE = 'services/email-service/Dockerfile';
const EE_DOCKERFILE = 'ee/email-service/Dockerfile';
const read = file => readFileSync(path.join(REPO_ROOT, file), 'utf8');

// Instructions only: comments may differ freely.
const instructions = file => read(file).split('\n').filter(line => line.trim() && !line.startsWith('#'));

// Every instruction that may exist in one edition and not the other.
const CE_ONLY = [
  'ARG INCLUDE_EE',
  'RUN if [ -n "$INCLUDE_EE" ]; then \\',
  '      echo "ERROR: INCLUDE_EE is not supported. Build the Enterprise image with ee/email-service/Dockerfile." >&2; \\',
  '      exit 1; \\',
  '    fi',
  'RUN if [ -e /app/ee ] || [ -e dist/ee ]; then \\',
  '      echo "ERROR: the CE email-service image contains ee/ code." >&2; exit 1; \\',
  '    fi',
];
const EE_ONLY = [
  'COPY ee/packages/email-conversations/ /app/ee/packages/email-conversations/',
  'COPY scripts/verify-email-conversation-runtime.mjs /app/scripts/',
  'RUN node /app/scripts/verify-email-conversation-runtime.mjs email-service && rm -rf /app/scripts',
  'ENV EDITION=enterprise',
];

function without(lines, removals, label) {
  const remaining = [...lines];
  let from = 0;
  for (const removal of removals) {
    const index = remaining.indexOf(removal, from);
    assert.notEqual(index, -1, `${label} is missing its edition line: ${removal}`);
    remaining.splice(index, 1);
    from = index;
  }
  return remaining;
}

test('the Dockerfiles differ only in the listed edition lines', () => {
  assert.deepEqual(
    without(instructions(EE_DOCKERFILE), EE_ONLY, EE_DOCKERFILE),
    without(instructions(CE_DOCKERFILE), CE_ONLY, CE_DOCKERFILE),
  );
});

function emailService(files, env = {}, profiles = []) {
  const environment = { ...process.env, NEXT_PUBLIC_BASE_URL: 'http://localhost:3000',
    E2E_CALLBACK_TLS_DIR: '/tmp/email-service-images-tls', ...env };
  delete environment.COMPOSE_FILE;
  delete environment.COMPOSE_PROFILES;
  const result = spawnSync('docker', ['compose', '-p', 'guard', '--env-file', '/dev/null',
    ...profiles.flatMap(profile => ['--profile', profile]), ...files.flatMap(file => ['-f', file]), 'config', '--format', 'json'],
  { cwd: REPO_ROOT, env: environment, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  assert.equal(result.status, 0, `docker compose config failed for [${files.join(', ')}]:\n${result.stderr}`);
  const service = JSON.parse(result.stdout).services['email-service'];
  assert.ok(service, `[${files.join(', ')}] has no email-service`);
  return service;
}

function assertEdition(service, edition, label) {
  assert.equal(service.environment.EDITION, edition, `${label}: EDITION`);
  assert.equal(service.build.dockerfile, edition === 'enterprise' ? EE_DOCKERFILE : CE_DOCKERFILE,
    `${label}: Dockerfile`);
  assert.equal(service.build.args?.INCLUDE_EE, undefined, `${label}: the edition needs no build argument`);
}

const dev = edition => ['docker-compose.base.yaml', `docker-compose.${edition}.yaml`];
const prebuilt = edition => ['docker-compose.prebuilt.base.yaml', `docker-compose.prebuilt.${edition}.yaml`];
const e2e = ['docker-compose.base.yaml', 'docker-compose.ce.yaml', 'docker-compose.prod.yaml',
  'docker-compose.setup-ubuntu.override.yaml', 'docker-compose.imap-test.yaml', 'docker-compose.e2e-emulators.yaml'];

describe('Compose stacks pair the email-service Dockerfile with EDITION', () => {
  for (const [short, edition] of [['ce', 'community'], ['ee', 'enterprise']]) {
    for (const [label, files] of [
      [`base+${short}`, dev(short)],
      [`root+base+${short}`, ['docker-compose.yaml', ...dev(short)]],
      [`base+${short}+prod`, [...dev(short), 'docker-compose.prod.yaml']],
      [`prebuilt ${short}`, prebuilt(short)],
    ]) {
      test(label, () => assertEdition(emailService(files), edition, label));
    }
  }

  // imap.ce always builds the Community image, also when layered over EE.
  for (const [label, files] of [
    ['base+ce+imap.ce+imap-test', [...dev('ce'), 'docker-compose.imap.ce.yaml', 'docker-compose.imap-test.yaml']],
    ['root+base+ee+imap.ce+imap-test', ['docker-compose.yaml', ...dev('ee'), 'docker-compose.imap.ce.yaml',
      'docker-compose.imap-test.yaml']],
  ]) {
    test(`${label}: Community whatever APP_EDITION says`, () => {
      // The MinIO services this overlay depends on sit behind the `test` profile.
      assertEdition(emailService(files, { APP_EDITION: 'enterprise' }, ['test']), 'community', label);
    });
  }

  test('each E2E lane runs its own image', () => {
    const community = emailService(e2e);
    assertEdition(community, 'community', 'community E2E');
    assert.equal(community.image, undefined);
    const enterprise = emailService([...e2e, 'docker-compose.e2e-ee.yaml']);
    assertEdition(enterprise, 'enterprise', 'enterprise E2E');
    assert.equal(enterprise.image, 'alga-e2e-test-email-service-ee:latest');
  });
});

test('each browser edition requires only its own email-service candidate', () => {
  for (const [edition, expected, excluded] of [
    ['enterprise', 'email-service-ee', 'email-service'],
    ['community', 'email-service', 'email-service-ee'],
  ]) {
    const services = browserArtifactServices(edition);
    assert.ok(services.includes(expected), `${edition} needs ${expected}`);
    assert.ok(!services.includes(excluded), `${edition} must not need ${excluded}`);
  }
});

test('the E2E workflow builds the image the Enterprise overlay runs', () => {
  const workflow = read('.github/workflows/e2e-fresh-install-tests.yaml');
  assert.match(workflow, /- service: email-service-ee\n\s+dockerfile: ee\/email-service\/Dockerfile\n\s+image: alga-e2e-test-email-service-ee:latest/);
  assert.match(workflow, /EMAIL_ARCHIVE: \$\{\{ matrix\.edition == 'enterprise' && 'email-service-ee' \|\| 'email-service' \}\}/);
});
