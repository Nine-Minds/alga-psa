// The Enterprise permission catalog (ee/server/permission-catalog) must reach every
// layout that runs Enterprise migrations. The loader skips a missing directory
// without an error, so an image that forgets the copy migrates with the Community
// catalog and records the permission migrations as done.
//
// Each layout is laid out from its own recipe in a temp directory. A layout sits
// below its temp root ("<root>/app") so that nothing outside it can satisfy the loader.
//
// Run: node --test scripts/tests/server-image-permission-catalog.test.mjs

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const MIGRATION = '20261228120000_backfill_mcp_event_subscribe_permission.cjs';
const EMAIL_CONVERSATION_MIGRATIONS = [
  '20261230002000_create_email_conversation_outbound_routes.cjs',
  '20261230100300_create_email_conversation_inbound_receipts.cjs',
  '20261230002100_add_email_conversation_resend_correlation.cjs',
  '20261231120000_create_email_conversation_held_sources.cjs',
];
const CONTRIBUTED = [
  'mcp_event:subscribe',
  'service_principal:create',
  'service_principal:delete',
  'service_principal:read',
  'service_principal:update',
];

const require = createRequire(import.meta.url);
const read = (file) => readFileSync(path.join(REPO_ROOT, file), 'utf8');
const temporary = [];

after(() => {
  for (const directory of temporary) rmSync(directory, { recursive: true, force: true });
});

function newApp() {
  // realpath: macOS /var is a symlink, and __dirname inside the copies is resolved.
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'alga-permission-catalog-')));
  temporary.push(root);
  const app = path.join(root, 'app');
  mkdirSync(app);
  return app;
}

function copy(source, destination) {
  mkdirSync(path.dirname(destination), { recursive: true });
  cpSync(path.join(REPO_ROOT, source), destination, { recursive: true });
}

/** Contributed entries the catalog in `migrations` loads; also proves it is valid. */
function contributedIn(migrations) {
  const permissions = path.join(migrations, 'utils/permissions');
  const catalog = require(path.join(permissions, 'catalog.cjs'));
  const { collectCatalogErrors } = require(path.join(permissions, 'catalogValidation.cjs'));
  assert.deepEqual(collectCatalogErrors(), []);
  assert.match(catalog.catalogVersion(), /^v1-[0-9a-f]{16}$/);
  assert.ok(catalog.ACTIVE_PERMISSIONS.length > CONTRIBUTED.length);
  return catalog.ACTIVE_PERMISSIONS
    .filter(({ resource }) => ['mcp_event', 'service_principal'].includes(resource))
    .map(({ resource, action }) => `${resource}:${action}`)
    .sort();
}

/** COPY instructions of a Dockerfile, in order. */
function copies(dockerfile) {
  return [...read(dockerfile).matchAll(/^COPY ((?:--\S+ )*)(\S+) (\S+)$/gm)]
    .map(([, flags, source, destination]) => ({ flags: flags.trim(), source, destination }));
}

const serverImageCopies = copies('ee/server/Dockerfile')
  .filter(({ destination }) => destination.startsWith('./server/migrations'));

function serverImage() {
  const app = newApp();
  for (const { source, destination } of serverImageCopies) copy(source, path.join(app, destination));
  return app;
}

/** knex stand-in: records every table it is asked for and has no tenants. */
function emptyDatabase() {
  const tables = [];
  const knex = (table) => {
    tables.push(table);
    return { orderBy: () => ({ select: async () => [] }) };
  };
  return { knex, tables };
}

describe('Enterprise server image', () => {
  test('copies the contributions after both migration trees, with the same owner', () => {
    assert.deepEqual(serverImageCopies, [
      { flags: '--chown=1000:1000', source: './server/migrations/', destination: './server/migrations/' },
      { flags: '--chown=1000:1000', source: './ee/server/migrations/', destination: './server/migrations/' },
      {
        flags: '--chown=1000:1000',
        source: './ee/server/permission-catalog/',
        destination: './server/migrations/utils/permissions/contributions/',
      },
    ]);
  });

  test('loads the Enterprise permissions, and the backfill reaches the tenants', async () => {
    const migrations = path.join(serverImage(), 'server/migrations');
    assert.deepEqual(contributedIn(migrations), CONTRIBUTED);

    const { knex, tables } = emptyDatabase();
    await require(path.join(migrations, MIGRATION)).up(knex);
    assert.deepEqual(tables, ['tenants']);
  });

  test('without the contributions the backfill throws before it queries anything', async () => {
    const migrations = path.join(serverImage(), 'server/migrations');
    rmSync(path.join(migrations, 'utils/permissions/contributions'), { recursive: true });
    assert.deepEqual(contributedIn(migrations), []);

    const { knex, tables } = emptyDatabase();
    await assert.rejects(require(path.join(migrations, MIGRATION)).up(knex), /Enterprise permission catalog was not packaged/);
    assert.deepEqual(tables, []);
  });

  test('the build-time guard passes with the contributions and fails without them', () => {
    const guard = read('ee/server/Dockerfile').match(/^RUN (node -e ".*permissions\/catalog\.cjs.*")$/m)?.[1];
    assert.ok(guard, 'ee/server/Dockerfile must check the packaged catalog');
    const app = serverImage();
    const run = () => spawnSync('sh', ['-c', guard.replaceAll('/app/', `${app}/`)], { encoding: 'utf8' });

    const packaged = run();
    assert.equal(packaged.status, 0, packaged.stderr);
    rmSync(path.join(app, 'server/migrations/utils/permissions/contributions'), { recursive: true });
    const missing = run();
    assert.notEqual(missing.status, 0);
    assert.match(missing.stderr, /packaged Enterprise permission catalog is incomplete/);
  });
});

test('a Community layout loads the catalog without contributions', () => {
  const migrations = path.join(newApp(), 'server/migrations');
  copy('server/migrations', migrations);
  assert.deepEqual(contributedIn(migrations), []);
});

describe('setup images', () => {
  // The merge step of setup/entrypoint.sh, run against a temp /app.
  const mergeStep = read('setup/entrypoint.sh')
    .match(/^ *mkdir -p \/app\/server\/combined-migrations\n[\s\S]*?(?=^ *# Create a temporary knexfile)/m)?.[0];

  for (const dockerfile of ['setup/Dockerfile', 'setup/Dockerfile.ubuntu']) {
    test(`${dockerfile} packages the Enterprise catalog and S23 migrations`, () => {
      assert.ok(mergeStep, 'setup/entrypoint.sh must build combined-migrations');
      const app = newApp();
      for (const { source, destination } of copies(dockerfile)) {
        if (!/^(ee\/)?server\/migrations|^ee\/server\/permission-catalog/.test(source)) continue;
        copy(source, path.resolve(app, destination.replace(/^\/app\//, '')));
      }
      execFileSync('bash', ['-ec', `log() { :; }\n${mergeStep.replaceAll('/app/', `${app}/`)}`]);

      assert.deepEqual(contributedIn(path.join(app, 'server/combined-migrations')), CONTRIBUTED);
      const migrations = path.join(app, 'server/combined-migrations');
      const community = path.join(app, 'server/migrations');
      for (const filename of EMAIL_CONVERSATION_MIGRATIONS) {
        const migration = require(path.join(migrations, filename));
        assert.equal(typeof migration.up, 'function');
        assert.equal(typeof migration.down, 'function');
        assert.equal(existsSync(path.join(community, filename)), false);
      }
      assert.deepEqual(contributedIn(community), []);
    });
  }
});

describe('other Enterprise layouts', () => {
  test('loads checkout migrations directly with helpers from the base migration tree', () => {
    const enterprise = path.join(REPO_ROOT, 'ee/server/migrations');
    assert.equal(existsSync(path.join(enterprise, 'utils')), false);
    for (const filename of EMAIL_CONVERSATION_MIGRATIONS) {
      const migration = require(path.join(enterprise, filename));
      assert.equal(typeof migration.up, 'function');
      assert.equal(typeof migration.down, 'function');
    }
  });

  test('scripts/merge-migrations.sh', () => {
    const app = newApp();
    const migrations = path.join(app, 'migrations');
    execFileSync('bash', [path.join(REPO_ROOT, 'scripts/merge-migrations.sh')], {
      env: { ...process.env, MIGRATIONS_TARGET: migrations, SEEDS_TARGET: path.join(app, 'seeds') },
    });
    assert.deepEqual(contributedIn(migrations), CONTRIBUTED);
  });

  test('ee/setup/Dockerfile.dev ships them at the checkout path under /app', () => {
    assert.ok(copies('ee/setup/Dockerfile.dev').some(({ source, destination }) => (
      source === 'ee/server/permission-catalog' && destination === '/app/ee/server/permission-catalog')));
  });

  for (const file of ['docker-compose.ee.yaml', 'docker-compose.prebuilt.ee.yaml']) {
    test(`${file} mounts them next to the Enterprise migrations`, () => {
      const { volumes } = YAML.parse(read(file), { merge: true, logLevel: 'error' }).services.setup;
      assert.ok(volumes.some(({ source }) => source === './ee/server/migrations'));
      assert.deepEqual(volumes.find(({ source }) => source === './ee/server/permission-catalog'), {
        type: 'bind',
        source: './ee/server/permission-catalog',
        target: '/app/ee/server/permission-catalog',
        read_only: true,
      });
    });
  }
});
