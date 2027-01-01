import { execFileSync, spawnSync } from 'node:child_process';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseAllDocuments } from 'yaml';

const repoRoot = path.resolve(path.join(import.meta.dirname, '..', '..', '..', '..'));
const chart = path.join(repoRoot, 'ee/helm/email-service');
const applianceValues = path.join(repoRoot, 'ee/appliance/flux/profiles/single-node/values/email-service.single-node.yaml');

function image(args) {
  const output = execFileSync('helm', ['template', 'email-service', chart, ...args], { encoding: 'utf8' });
  const deployment = parseAllDocuments(output).map((document) => document.toJSON())
    .find((document) => document?.kind === 'Deployment');
  return deployment.spec.template.spec.containers.find((container) => container.name === 'email-service').image;
}

test('appliance and default values deploy the Enterprise email-service image', () => {
  assert.equal(image(['-f', applianceValues, '--set', 'image.tag=abc123']), 'ghcr.io/nine-minds/email-service-ee:abc123');
  assert.equal(image([]), 'email-service-ee:latest');
});

test('the chart refuses the Community image under an Enterprise edition', () => {
  for (const edition of ['enterprise', 'ee', 'Enterprise']) {
    const result = spawnSync('helm', ['template', 'email-service', chart,
      '--set', 'image.repository=ghcr.io/nine-minds/email-service-ce', '--set', `app.edition=${edition}`], { encoding: 'utf8' });
    assert.notEqual(result.status, 0, `edition ${edition} must fail`);
    assert.match(result.stderr, /Use the email-service-ee repository/);
  }
});

test('the guard leaves other pairings alone, including rollback to the old repository', () => {
  assert.equal(image(['--set', 'image.repository=ghcr.io/nine-minds/email-service-ce', '--set', 'app.edition=community']),
    'ghcr.io/nine-minds/email-service-ce:latest');
  assert.equal(image(['--set', 'image.repository=ghcr.io/nine-minds/email-service']), 'ghcr.io/nine-minds/email-service:latest');
});
