import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { load, loadAll } from 'js-yaml';
import { describe, expect, it } from 'vitest';

const repositoryRoot = path.resolve(import.meta.dirname, '../../../..');
const chartPath = path.join(repositoryRoot, 'ee/helm/temporal-worker');
const applianceValuesDirectory = path.join(repositoryRoot, 'ee/appliance/flux/profiles/single-node/values');
const helmPath = process.env.HELM_BIN || 'helm';

function render(chart: string, args: string[] = []): any[] {
  return loadAll(execFileSync(helmPath, ['template', 'test', chart, ...args], {
    cwd: repositoryRoot,
    encoding: 'utf8',
  }));
}

function environment(documents: any[], kind = 'Deployment'): Record<string, any> {
  const container = documents.find(document => document?.kind === kind).spec.template.spec.containers[0];
  return Object.fromEntries(container.env.map((entry: any) => [entry.name, entry]));
}

it('keeps maintenance tracker retirement off until the deployment opts in', () => {
  const setting = 'ALGA_RETIRE_LEGACY_MAINTENANCE_TRACKERS';
  expect(environment(render(chartPath))[setting].value).toBe('false');
  expect(environment(render(chartPath, ['--set', 'maintenanceTrackerRetirement.enabled=true']))[setting].value).toBe('true');
});

describe('temporal-worker direct database Helm rendering', () => {
  it('uses the same direct endpoint as alga-core, distinct from the appliance pool', () => {
    const worker = environment(render(chartPath, [
      '--values', path.join(applianceValuesDirectory, 'temporal-worker.single-node.yaml'),
    ]));
    const core = render(path.join(repositoryRoot, 'helm'), [
      '--values', path.join(applianceValuesDirectory, 'alga-core.single-node.yaml'),
    ]);
    const server = environment(core);
    expect(worker.DB_HOST_ADMIN).toEqual(server.DB_HOST_ADMIN);
    expect(worker.DB_PORT_ADMIN).toEqual(server.DB_PORT_ADMIN);
    expect(worker.DB_HOST_ADMIN.value).toBe('db.msp.svc.cluster.local');
    expect(worker.DB_PORT_ADMIN.value).toBe('5432');
    expect(worker.DB_HOST_ADMIN.value).not.toBe(worker.DB_HOST.value);
    expect(worker.DB_PORT.value).toBe('6432');

    // The bootstrap provisions this PostgreSQL login with the same password
    // secret the worker uses, including for its dedicated apply lock session.
    const setup = environment(core, 'Job');
    expect(worker.DB_USER_SERVER.value).toBe('app_user_pgbouncer');
    expect(worker.DB_USER_SERVER.value).toBe(setup.DB_USER_PGBOUNCER.value);
    expect(worker.DB_PASSWORD_SERVER.valueFrom).toEqual(setup.DB_PASSWORD_PGBOUNCER.valueFrom);
    expect(worker.DB_PASSWORD_SERVER.valueFrom.secretKeyRef).toEqual({
      name: 'db-credentials', key: 'DB_PASSWORD_PGBOUNCER',
    });
  });

  it.each([[], ['--set', 'db.host=pgbouncer.msp.svc.cluster.local,db.port=6432']])(
    'omits unset direct endpoints without falling back to the application endpoint (%j)', (...args) => {
      const env = environment(render(chartPath, args));
      expect(env).not.toHaveProperty('DB_HOST_ADMIN');
      expect(env).not.toHaveProperty('DB_PORT_ADMIN');
    }
  );

  it.each([
    ['db.adminHost=direct-postgres', 'DB_HOST_ADMIN', 'direct-postgres', 'DB_PORT_ADMIN'],
    ['db.adminPort=5433', 'DB_PORT_ADMIN', '5433', 'DB_HOST_ADMIN'],
  ])('does not supply the missing half of a partial endpoint (%s)', (setting, present, value, absent) => {
    const env = environment(render(chartPath, ['--set', setting]));
    expect(env[present]).toEqual({ name: present, value });
    expect(env).not.toHaveProperty(absent);
  });

  it.each([
    ['examples/development-values.yaml', 'localhost'],
    ['test-values.yaml', 'postgresql.default.svc.cluster.local'],
  ])('sets both direct endpoint variables in %s', (values, host) => {
    const env = environment(render(chartPath, ['--values', path.join(chartPath, values)]));
    expect(env.DB_HOST_ADMIN.value).toBe(host);
    expect(env.DB_PORT_ADMIN.value).toBe('5432');
  });

  it.each([
    ['docker-compose.ee.yaml', '${DB_HOST_ADMIN:-postgres}', '${DB_PORT_ADMIN:-5432}'],
    ['docker-compose.e2e-emulators.yaml', 'postgres', '5432'],
    ['ee/temporal-workflows/docker-compose.yaml', 'postgres', '5432'],
  ])('provides direct endpoints in the worker launched by %s', (file, host, port) => {
    // These Compose tags affect merges/ports, not the worker environment read here.
    const document = load(readFileSync(path.join(repositoryRoot, file), 'utf8')
      .replace(/!(?:override|reset)\b/g, '')) as any;
    const env = document.services['temporal-worker'].environment;
    const values = Array.isArray(env)
      ? Object.fromEntries(env.map((entry: string) => [entry.slice(0, entry.indexOf('=')), entry.slice(entry.indexOf('=') + 1)]))
      : env;
    expect(values.DB_HOST_ADMIN).toBe(host);
    expect(values.DB_PORT_ADMIN).toBe(port);
  });

  it('bypasses StackGres pooling in the standalone Kubernetes deployment', () => {
    const env = environment(loadAll(readFileSync(path.join(
      repositoryRoot, 'ee/temporal-workflows/k8s/deployment.yaml'
    ), 'utf8')));
    expect(env.DB_HOST_ADMIN.value).toBe('pgvector.stackgres-pgvector.svc.cluster.local');
    expect(env.DB_PORT_ADMIN.value).toBe('5433');
    expect(env.DB_PORT.value).toBe('5432');
  });
});
