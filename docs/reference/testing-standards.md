# Testing Standards

This document outlines testing conventions, file organization, and naming patterns for the AlgaPSA codebase.

## Table of Contents

1. [Test Directory Structure](#test-directory-structure)
2. [Test Type Guidelines](#test-type-guidelines)
3. [File Naming Patterns](#file-naming-patterns)
4. [Test Organization Decision Tree](#test-organization-decision-tree)
5. [Running Tests](#running-tests)
6. [Test File Templates](#test-file-templates)
7. [Key Principles](#key-principles)

## Test Directory Structure

```
server/src/test/
├── unit/              # Isolated tests with mocked dependencies
│   ├── components/    # React component tests
│   ├── app/          # App-level tests (mirroring app structure)
│   ├── project-actions/  # Domain-specific action tests
│   └── workflow/     # Workflow-related tests
├── integration/       # Multi-component tests with real database
├── infrastructure/    # Full system scenarios (billing, invoicing, etc.)
├── e2e/              # End-to-end API and workflow tests
│   ├── api/          # REST API endpoint tests
│   ├── email-settings/  # Email workflow tests
│   ├── factories/    # Test data factories
│   ├── fixtures/     # Test fixtures
│   └── utils/        # E2E test utilities
├── mocks/            # Shared mocks
└── utils/            # General test utilities

ee/temporal-workflows/src/__tests__/
├── e2e/              # Temporal workflow E2E tests
└── activities/__tests__/  # Temporal activity tests
```

## Test Type Guidelines

### 1. Unit Tests (`server/src/test/unit/`)

**When to use:** Testing individual functions, classes, or components in isolation

**Naming convention:** `<feature>.test.ts` or `<ComponentName>.test.tsx`

**Location options:**
- **Centralized** (preferred): `server/src/test/unit/`
- **Colocated**: Next to source file (e.g., `lib/auth/sessionCookies.test.ts`)
  - Only use for utilities that are deeply coupled to their implementation

**Examples:**
- `bucketUsageService.test.ts` - Service function tests
- `auth.test.ts` - Authentication logic tests
- `EmailProviderConfiguration.test.tsx` - Component tests

**Characteristics:**
- Heavy use of mocks and stubs via Vitest's `vi.mock()`
- No real database connections
- Fast execution (< 1 second per test)
- Test single responsibility/function
- Use `@vitest-environment jsdom` comment for React component tests

**Subdirectory organization:**
- `components/` - UI component tests
- `app/` - Mirror app directory structure for page/route tests
- Domain-specific folders (e.g., `project-actions/`, `workflow/`)

### 2. Integration Tests (`server/src/test/integration/`)

**When to use:** Testing multiple components working together with real dependencies

**Naming convention:** `<feature>Integration.test.ts` or `<feature><Purpose>.test.ts`

**Examples:**
- `bucketUsageIntegration.test.ts`
- `emailProviderIntegration.test.ts`
- `googleProviderDatabase.test.ts`

**Characteristics:**
- Use real database connections via `createTenantKnex()`
- Test interactions between services, actions, and data layer
- Test data persistence and retrieval
- May use `TestContext` for setup
- Moderate execution time (1-5 seconds per test)

### 3. Infrastructure Tests (`server/src/test/infrastructure/`)

**When to use:** Testing complete business workflows and complex system scenarios

**Naming convention:**
- Simple features: `<feature>.test.ts`
- Complex features: `<feature>_<aspect>.test.ts` (split by concern)

**Examples:**
- `projectManagement.test.ts`
- `billingInvoiceGeneration_tax.test.ts`
- `billingInvoiceGeneration_discounts.test.ts`
- `billingInvoiceGeneration_edgeCases.test.ts`
- `creditExpirationCore.test.ts`

**Characteristics:**
- Full system testing with real database
- Test complete business workflows (billing cycles, invoice generation, etc.)
- Use `TestContext.createHelpers()` for comprehensive setup
- Long-running tests (5-30 seconds per test)
- Often require seed data and complex fixtures
- **Split large test suites** by aspect using underscore notation

**Database bring-up pattern (Billing suites):**
- Override pgbouncer defaults to connect directly to PostgreSQL in test runs (`process.env.DB_PORT = '5432'` and remap `DB_HOST` to `localhost` when necessary).
- Use the shared context harness: `const { beforeAll, beforeEach, afterEach, afterAll } = TestContext.createHelpers();`
- In `beforeAll`, call `setupContext({ runSeeds: true, cleanupTables: [...] })` to provision the tenant, preload reference data, and register table cleanups.
- Refresh the scoped context in `beforeEach` via `resetContext()`, then reseed tenant-scoped data (e.g., tax regions, numbering seeds) needed for each test.
- Roll back with `rollbackContext()` in `afterEach` and tear everything down with `cleanupContext()` in `afterAll` so temporary schemas/tables are dropped cleanly.

**When to split tests:**
- Test file exceeds 500 lines
- Multiple distinct concerns (tax, discounts, edge cases, etc.)
- Different setup requirements per concern
- Example: Invoice generation split into `_tax`, `_discounts`, `_subtotal`, `_edgeCases`, `_consistency`

### 4. E2E Tests (`server/src/test/e2e/`)

**When to use:** Testing complete user workflows, API endpoints, and system integration

**Naming convention:** `<feature>.e2e.test.ts`

**Examples:**
- `companies.e2e.test.ts` - Company API endpoints
- `email-only.e2e.test.ts` - Email workflow
- `oauth-flow.test.ts` - OAuth integration

**Subdirectory organization:**
- `api/` - REST API endpoint tests
  - Follow pattern: `<resource>.e2e.test.ts`
  - Example: `companies.e2e.test.ts`, `tickets.e2e.test.ts`
- `email-settings/` - Email-specific workflow tests
- `utils/` - E2E utilities (e.g., `e2eTestSetup.ts`, `apiTestHelpers.ts`)
- `factories/` - Test data factories for creating realistic test data
- `fixtures/` - Static test data files

**Characteristics:**
- Test complete API request/response cycles
- Authenticate with real API keys (via `x-api-key` header)
- Test full workflows end-to-end
- Use `setupE2ETestEnvironment()` helper
- Moderate to long execution time (5-30 seconds per test)
- Test authentication, authorization, validation, error handling

### 5. Temporal Workflow Tests (`ee/temporal-workflows/src/__tests__/`)

**When to use:** Testing Temporal workflows and activities (Enterprise Edition only)

**Naming convention:**
- E2E: `<workflow>.e2e.test.ts`
- Activities: `<activity>.test.ts` or `<activity>.temporal.test.ts`
- Standalone: `<activity>-standalone.test.ts`

**Examples:**
- `email-only.e2e.test.ts`
- `tenant-creation-workflow.e2e.test.ts`
- `email-activities.temporal.test.ts`
- `email-activities-standalone.test.ts`

**Subdirectory organization:**
- `e2e/` - Full workflow integration tests
- `activities/__tests__/` - Activity unit and integration tests

### 6. Playwright Tests (Browser E2E)

**When to use:** Testing browser-based user interactions (currently limited use)

**Location:** `ee/server/src/__tests__/integration/`

**Configuration:** `playwright.config.ts`

**Note:** Playwright is configured but not widely used. Most E2E testing uses Vitest.

### Playwright E2E (EE) With Fresh DB

For Enterprise Playwright browser tests (VS Code runner and CLI), we keep a clean, migrated, and seeded database at test-session startup. This avoids flakiness and makes tests deterministic.

- Where: `ee/server/src/__tests__/integration/**`
- Config: `ee/server/playwright.config.ts`, `ee/server/playwright.global-setup.ts`
- Bootstrap: `scripts/bootstrap-playwright-db.ts`

How It Works
- Fresh DB per Playwright session, before the web server starts:
  - `ee/server/playwright.config.ts` runs the DB bootstrap script in `webServer.command` before `npm run dev`:
    - `cd ../../ && node --import tsx/esm scripts/bootstrap-playwright-db.ts && NEXT_PUBLIC_EDITION=enterprise npm run dev`
  - In VS Code Playwright UI mode this runs once per “Restart” of the runner (session start). Click “Restart” in the Playwright panel to rebuild the DB.
- The bootstrap script:
  - Drops and recreates the Playwright test database, runs all migrations and seeds.
  - Provisions `app_user` and grants privileges.
  - Reads credentials from `server/.env` (override with `PLAYWRIGHT_DB_*`).
- globalSetup applies Playwright DB env so the dev server connects to the right DB.

Authentication in Playwright (avoiding login flakiness)
- Problem: Interactive login during Playwright runs is slow and brittle (middleware redirects, cookie domain/host, edge-runtime session token decoding, etc.).
- Solution: For UI automation we bypass interactive auth and keep routes accessible in test runs:
  - Add a targeted bypass in middleware for MSP routes when `E2E_AUTH_BYPASS=true`.
    - Code: `server/src/middleware.ts` guards `/msp/*` with `if (process.env.E2E_AUTH_BYPASS === 'true') return NextResponse.next()`.
  - Enable the bypass only for Playwright’s dev server:
    - `ee/server/playwright.config.ts` sets `env: { E2E_AUTH_BYPASS: 'true' }` in `webServer.env`.
  - Keep prod/staging secure: do not set `E2E_AUTH_BYPASS` outside of test/dev.
- Why this approach:
  - Eliminates cookie/host mismatch issues between `localhost` vs. `canonical.localhost`.
  - Avoids edge vs. node token decoding differences.
  - Focuses Playwright on UI correctness instead of auth.

Notes
- If a specific test must exercise auth flows, disable bypass for that test run (unset `E2E_AUTH_BYPASS`) and use a test-only auth helper to seed a valid session cookie on the expected host.
- For API E2E tests prefer `x-api-key` with per-test keys rather than browser sessions.
- When you need bespoke data, prefer hitting the actual product route and seed mocks through Playwright (for example via `page.addInitScript` to populate `window.__ALGA_PLAYWRIGHT_*`) instead of building a dedicated UI harness page.
- To bypass the MSP login wall, reuse `applyPlaywrightAuthEnvDefaults` and `setupAuthenticatedSession` (or mint your own cookie with `@auth/core/jwt`) from `ee/server/src/__tests__/integration/helpers/playwrightAuthSessionHelper.ts`.

Test File Pattern (seeded data; no DB writes)
- Use an admin Knex connection to query seed data for test setup (bypasses RLS/ACL).
- Do not create tenants/users in tests. Pick a seeded user and mint a valid Auth.js cookie.

Template
```ts
// ee/server/src/__tests__/integration/my-feature.playwright.test.ts
import { test, expect } from '@playwright/test';
import { encode } from '@auth/core/jwt';
import { knex as createKnex } from 'knex';
import { PLAYWRIGHT_DB_CONFIG } from './utils/playwrightDatabaseConfig';

function adminDb() {
  return createKnex({
    client: 'pg',
    connection: {
      host: PLAYWRIGHT_DB_CONFIG.host,
      port: PLAYWRIGHT_DB_CONFIG.port,
      database: PLAYWRIGHT_DB_CONFIG.database,
      user: PLAYWRIGHT_DB_CONFIG.adminUser,   // admin for read access to seeds
      password: PLAYWRIGHT_DB_CONFIG.adminPassword,
    },
    pool: { min: 0, max: 5 },
  });
}

async function getSeededUser(db, email?: string) {
  if (email) {
    const row = await db('users').where({ email: email.toLowerCase() }).first();
    if (row) return row;
  }
  const any = await db('users').first();
  if (!any) throw new Error('No seeded users found. Check seeds.');
  return any;
}

async function setSessionCookie(page, user) {
  const token = await encode({
    token: {
      sub: user.user_id,
      id: user.user_id,
      email: user.email,
      tenant: user.tenant,
      user_type: user.user_type || 'client',
    },
    secret: process.env.NEXTAUTH_SECRET!,
    maxAge: 60 * 60,
    salt: 'authjs.session-token',
  });
  await page.context().addCookies([{
    name: 'authjs.session-token',
    value: token,
    url: 'http://localhost:3000',
    httpOnly: true,
    secure: false,
    sameSite: 'Lax',
  }]);
}

test.describe('My Feature', () => {
  test.setTimeout(180_000); // allow time for first-run migrations
  let db;
  test.beforeAll(async () => { db = adminDb(); });
  test.afterAll(async () => { await db?.destroy().catch(() => undefined); });

  test('happy path', async ({ page }) => {
    const seeded = await getSeededUser(db, process.env.CLIENT_PORTAL_TEST_EMAIL);
    await setSessionCookie(page, seeded);
    await page.goto('http://localhost:3000/some/route');
    await expect(page.getByText('Welcome')).toBeVisible();
  });
});
```

Running
- VS Code Playwright panel:
  - Click “Restart” to start a new session; the Runner executes the DB bootstrap and then starts Next. Subsequent runs reuse the server/DB until you restart.
- CLI:
  - `npx playwright test ee/server/src/__tests__/integration/<file>.playwright.test.ts`
  - The DB bootstrap runs before `npm run dev` (per session).

Variations
- Reset every run: set `reuseExistingServer: false` in `ee/server/playwright.config.ts`; the server restarts and the DB bootstrap re-runs on every test run.
- Per‑fixture reset (advanced): add a dev-only reset endpoint and POST it from `beforeAll`. Use only if you need frequent resets while keeping the server running.
## File Naming Patterns

| Test Type | Pattern | Example |
|-----------|---------|---------|
| Unit | `<feature>.test.ts` | `bucketUsageService.test.ts` |
| Unit (Component) | `<ComponentName>.test.tsx` | `EmailProviderConfiguration.test.tsx` |
| Integration | `<feature>Integration.test.ts` | `bucketUsageIntegration.test.ts` |
| Integration (Specific) | `<feature><Purpose>.test.ts` | `googleProviderDatabase.test.ts` |
| Infrastructure | `<feature>.test.ts` | `projectManagement.test.ts` |
| Infrastructure (Split) | `<feature>_<aspect>.test.ts` | `billingInvoiceGeneration_tax.test.ts` |
| E2E | `<feature>.e2e.test.ts` | `companies.e2e.test.ts` |
| Temporal E2E | `<workflow>.e2e.test.ts` | `email-only.e2e.test.ts` |
| Temporal Activity | `<activity>.temporal.test.ts` | `email-activities.temporal.test.ts` |

## Test Organization Decision Tree

```
Is it testing a single function/class/component in isolation?
├─ YES → Unit Test (server/src/test/unit/)
│   ├─ Component? → server/src/test/unit/components/<Component>.test.tsx
│   ├─ App route? → server/src/test/unit/app/<path>/page.test.ts
│   └─ Service/Action? → server/src/test/unit/<feature>.test.ts
│
└─ NO → Does it test multiple components together?
    ├─ YES → Integration Test (server/src/test/integration/)
    │   └─ server/src/test/integration/<feature>Integration.test.ts
    │
    └─ NO → Does it test complete business workflows?
        ├─ YES → Infrastructure Test (server/src/test/infrastructure/)
        │   ├─ Simple? → server/src/test/infrastructure/<feature>.test.ts
        │   └─ Complex? → Split by aspect:
        │       ├─ server/src/test/infrastructure/<feature>_<aspect1>.test.ts
        │       └─ server/src/test/infrastructure/<feature>_<aspect2>.test.ts
        │
        └─ NO → Does it test API endpoints or complete user flows?
            └─ YES → E2E Test (server/src/test/e2e/)
                ├─ API? → server/src/test/e2e/api/<resource>.e2e.test.ts
                └─ Workflow? → server/src/test/e2e/<workflow-name>/<feature>.test.ts
```

## Continuous Integration

Test execution in CI is tiered to keep PR feedback fast while still exercising
the expensive suites regularly:

| Workflow | Trigger | What runs | Database |
|---|---|---|---|
| `unit-tests.yml` | every PR, push to main | `nx affected -t test` (DB-free unit suites across projects with a `test` target, Nx-cached; `server` is excluded because the server-unit shards below run its unit directory) + skipped-test budget guard | none |
| `unit-tests.yml` (coverage job) | push to main only | server unit suite with coverage, lcov uploaded as artifact (informational) | none |
| `integration-tests.yml` | PRs touching server/packages/shared/ee | Tier-1 gate: `server npm run test:integration:tier1` — the `tier1.manifest.json` floor (billing, accounting, authorization, intake, journeys) plus every suite whose import graph reaches the PR diff (`vitest --changed`); schema/harness changes run the full directory | Postgres service container (pgvector) |
| `integration-tests.yml` | nightly cron, manual dispatch (`suite: full`) | full `server/src/test/integration` suite | Postgres service container |
| `e2e-fresh-install-tests.yaml` | PRs (path-filtered), push to main | full docker-compose stack + Playwright | full stack |

Notes:
- CI sets `REQUIRE_DB=1`, which makes `describeWithDb()` (server/test-utils/requireDb.ts)
  **throw** instead of skipping when Postgres is unreachable. Never reintroduce
  silent `dbReachable ? describe : describe.skip` probes — a DB outage in CI must fail.
- CI pins the vitest shuffle seed via `VITEST_SEED` so order-dependent failures
  reproduce across reruns.
- Skipped tests are budgeted: `scripts/check-skip-budget.mjs` fails CI when the
  number of `.skip`/`xit`/`xdescribe` markers exceeds `skip-budget.json`. Lower the
  budget when you fix skips; raising it requires editing the budget file in your PR.
- New workflows start as non-required checks; they are promoted to required in
  branch protection after a green shakeout period.
- Main-branch and nightly runs append pass/coverage numbers to a shared Google
  Sheet so trends are visible over time — see [test-metrics.md](test-metrics.md).

## Coverage Roadmap (priority order)

Seeded suites exist for authorization, tenancy, job handlers, inbound webhooks,
and the billing money paths. Highest-value areas still needing depth:

1. Invoice generation & recurring billing (`packages/billing/src/actions/`) — extend the seeded integration suites
2. Payments (`paymentActions.ts`, `paymentWebhookHelpers.ts`, `ee/server/src/lib/payments`)
3. Tax (`taxService.ts`, tax actions) and accounting export (`accountingExportService.ts`, companySync adapters)
4. Integrations mappers (QuickBooks, Xero, CSV in `packages/integrations`)
5. API route contract tests (`server/src/app/api/v1/*`) — auth required, input validation, error shapes
6. `shared/billingClients` (54 files, ~1 test)
7. Email (`packages/email`), reports (`server/src/lib/reports`), EE integrations (Tactical RMM, NinjaOne)

When adding tests to a package that has none, give it a `vitest.config.ts`
(model: `packages/tickets/vitest.config.ts`) and a `"test": "vitest run"` script
so `nx affected -t test` picks it up in CI.

## Running Tests

### NPM Scripts

```bash
# All tests
npm test

# By type
npm run test:unit           # Unit tests only
npm run test:integration    # Integration tests only
npm run test:infrastructure # Infrastructure tests only
npm run test:e2e           # E2E tests only

# Specific suites
npm run test:e2e:email-settings  # Email E2E tests

# Watch mode
npm run test:watch         # Run tests in watch mode

# Local with config
npm run test:local         # Run with local config
```

### Collaboration integration tests

Install the collaboration service's locked dependencies from the repository
root with `npm ci --prefix hocuspocus --ignore-scripts`. With the isolated test
database configuration described above, run from `server/`:

```bash
CI=true REQUIRE_DB=1 REAL_REDIS=1 npx vitest run --config vitest.config.ts \
  src/test/integration/collaborativeEditing.integration.test.ts
```

The suite recreates its test database and owns ephemeral WebSocket and HTTP
ports. It does not require `RUN_HOCUSPOCUS_TESTS` or a developer's running
Hocuspocus instance. CI installs the same service lockfile before integration
execution. Do not run migration bootstraps concurrently on one PostgreSQL
instance, even with separate databases: role settings are shared.

The live cases use the actual Hocuspocus server, room validator, persistence
extension, persistence route and snapshot action. They verify two-client edits,
awareness, rejected tenant access, durable content after room eviction, and
HTTP authorization and tenant isolation. Browser authentication and database
routing are fixture seams; this suite does not prove browser UI behavior,
Redis fanout or the built collaboration container.

### RMM schedules with Temporal

`server/src/test/integration/rmm/rmmDeviceSyncSchedule.db.test.ts` runs both
PgBoss and Temporal coverage in the normal integration lane. The Temporal
fixture uses the installed `@temporalio/testing` SDK to launch its own local
server on an available port, with CLI release `v1.5.1` pinned. The SDK downloads
and caches that executable; a download or startup failure fails the suite.
No developer broker or `TEMPORAL_HOST` setting is required.

With the same isolated database configuration, run from `server/`:

```bash
CI=true REQUIRE_DB=1 REAL_REDIS=1 npx vitest run --config vitest.config.ts \
  src/test/integration/rmm/rmmDeviceSyncSchedule.db.test.ts
```

The Temporal cases verify schedule payload, reconciliation without duplicate
schedules, and cancellation when sync is disabled. They do not run a Temporal
worker or contact an RMM provider. PgBoss delivery and forwarded handler
dispatch have separate cases in the same suite. Fixture teardown closes the
runner connection and the owned Temporal server.

### Runner backend smoke tests

```bash
# Validate runner backend selection logic (Knative vs Docker)
npx vitest run ee/server/src/lib/extensions/__tests__/runner/backend.test.ts

# Spin up the local Docker runner (requires Docker)
npm run runner:up

# Check runner health and bundle-store wiring
curl http://localhost:${RUNNER_DOCKER_PORT:-8085}/healthz
# Fetch a static asset once a bundle is staged
curl -I "http://localhost:${RUNNER_DOCKER_PORT:-8085}/ext-ui/<extensionId>/<contentHash>/index.html"

# Tear down the runner stack
npm run runner:down
```

Use `.env.runner` (see `.env.runner.example`) to point the runner container at your bundle storage (MinIO/S3) and registry endpoints when validating the compose stack.

### Vitest Configuration

Tests use Vitest as the primary test runner, configured in `server/vitest.config.ts`:

- **Environment:** Node (default), jsdom (for React components)
- **Setup files:** `./src/test/setup.ts`
- **Global setup:** `./vitest.globalSetup.js`
- **Execution:** Serial files; server unit commands use a fresh worker per file, while DB suites retain their configured isolation
- **Timeout:** 20 seconds default

### Workspace execution gate

The **Workspace execution gate** in `workspace-tests.yml` combines the eight
additional workspace suites, including all three enterprise unit partitions.
It runs after every prerequisite reaches an outcome, including failure or
cancellation, and retains `test-results/workspace-gate/aggregate.json`.

The verifier reads the raw file/assertion collections and execution reports,
recomputes their results, and compares them with both the manifests and the
repository's candidate files. Every job must succeed; every required partition
must be present, complete, unfiltered and from the candidate revision with a
clean before/after source state. Missing or malformed artifacts, stale reports,
unmatched tests, unexpected skips and retrying only part of a suite cannot
satisfy the gate. An individual suite's result remains distinct from a failed
sibling in the same matrix.

Run the gate's behavioral and command-line checks with:

```bash
node --test scripts/tests/workspace-execution-gate.test.mjs
```

This check covers the additional-workspace workflow. It does not yet aggregate
the separate server unit, integration, infrastructure, browser and deployment
workflows, or establish effective GitHub branch protection by itself.

### Node tooling execution integrity

Run `node scripts/run-node-tooling-tests.mjs` from a checkout with Node 22 and
dependencies installed through `npm ci`. The `Node tooling execution complete`
job runs this command on every PR. It covers Node tests under `scripts/tests`,
the workflow and translation tooling, Microsoft Graph endpoint validation,
the browser emulator-control helper, the Graph emulator harness and the custom
ESLint rule. It needs localhost listeners for emulator tests; it does not need
vendor credentials or a production environment.
The launcher rebuilds the host and Stripe emulator packages from the checkout
before running their wire-level control tests.

The launcher discovers tracked and new test files, executes them serially, and
compares actual Node file summaries, registered cases and terminal results. Empty
files, missing completion, failed or cancelled cases, skips and todos reject the
lane even when Node itself exits zero. Node registers dynamic subtests during
execution, so the evidence labels those registrations accordingly; it does not
claim a separate static collection enumerated them in advance.

`test-results/node-tooling/` contains `events.jsonl`, `runner.log`, `discovery.json`
and `evidence.json`. CI retains them on success and failure. The evidence includes
revision, local dirty state, observed test identities and the complete selection.
Direct `node --test <file>` remains useful for diagnosis but does not establish
that the complete lane ran.

Manual exclusions live in `scripts/node-test-exclusions.json` and require a reason,
owner, tracking link and future review deadline. The optional local translation
baseline comparison is currently excluded because its baselines are gitignored
and CI uses explicit translation gates instead. It is not counted as passing
coverage. New roots and other test frameworks still need their own execution
assignment; this tooling lane alone is not the repository-wide test inventory.

### Appliance Node execution

Run `npm --prefix ee/appliance/status-ui ci`, then
`node scripts/run-appliance-tests.mjs` with Node 22, Docker and Helm available.
The `Appliance Node execution complete` job performs that preparation on every
PR. The runner rebuilds the status UI from the checkout and runs all Node test
files under `ee/appliance`, excluding generated overlays and dependencies.
It uses the same execution reconciliation as the tooling lane and currently
has no manual exclusions. Evidence is retained in `test-results/appliance/`.

These tests cover host-service HTTP behavior, operator/status models, rendered
Helm resources and packaging scripts. The ISO tests use a simulated ISO writer;
they do not establish that a physical machine or VM completed installation.
VM boot, upgrade and deployed application journeys still require their own
execution evidence.

## Test File Templates

### Unit Test Template

```typescript
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { functionUnderTest } from '@/lib/services/myService';

describe('MyService Unit Tests', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('functionUnderTest', () => {
    it('should handle expected input correctly', () => {
      // Arrange
      const input = 'test';

      // Act
      const result = functionUnderTest(input);

      // Assert
      expect(result).toBe('expected');
    });

    it('should throw error for invalid input', () => {
      // Arrange & Act & Assert
      expect(() => functionUnderTest(null)).toThrow();
    });
  });
});
```

### React Component Unit Test Template

```typescript
/**
 * @vitest-environment jsdom
 */
import React from 'react';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { vi, describe, it, expect, beforeEach } from 'vitest';
import '@testing-library/jest-dom';
import { MyComponent } from '../../../components/MyComponent';

// Mock dependencies
vi.mock('../../../lib/actions/myActions', () => ({
  myAction: vi.fn(),
}));

describe('MyComponent', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('should render with default props', () => {
    render(<MyComponent />);
    expect(screen.getByText('Expected Text')).toBeInTheDocument();
  });

  it('should handle user interaction', async () => {
    const user = userEvent.setup();
    render(<MyComponent />);

    await user.click(screen.getByRole('button', { name: /click me/i }));

    await waitFor(() => {
      expect(screen.getByText('Success')).toBeInTheDocument();
    });
  });
});
```

### Integration Test Template

```typescript
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { createTenantKnex } from 'server/src/lib/db';
import { Knex } from 'knex';
import { myService } from 'server/src/lib/services/myService';

describe('MyService Integration Tests', () => {
  let knex: Knex;
  let tenant: string;

  beforeAll(async () => {
    const { knex: testKnex, tenant: testTenant } = await createTenantKnex();
    knex = testKnex;
    tenant = testTenant || 'default-test-tenant';
  });

  afterAll(async () => {
    if (knex) {
      await knex.destroy();
    }
  });

  beforeEach(async () => {
    // Clean up test data
    await knex('test_table').where('tenant', tenant).del();
  });

  describe('myService function', () => {
    it('should persist data to database correctly', async () => {
      // Arrange
      const testData = { name: 'test' };

      // Act
      await myService.create(testData);

      // Assert
      const result = await knex('test_table')
        .where('tenant', tenant)
        .first();
      expect(result.name).toBe('test');
    });
  });
});
```

### Infrastructure Test Template

```typescript
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { TestContext } from '../../test-utils/testContext';
import { generateInvoiceForCycle } from '../../test-utils/billingTestHelpers';

describe('Invoice Generation Infrastructure Tests', () => {
  const testHelpers = TestContext.createHelpers();
  let context: TestContext;

  beforeAll(async () => {
    context = await testHelpers.beforeAll({
      runSeeds: true,
      cleanupTables: [
        'invoice_items',
        'invoices',
        'time_entries',
        'company_contract_lines'
      ],
      companyName: 'Test Company',
      userType: 'internal'
    });
  });

  afterAll(async () => {
    await testHelpers.afterAll();
  });

  describe('Complete Invoice Generation Workflow', () => {
    it('should generate invoice with correct tax calculations', async () => {
      // Arrange - Create complete test scenario
      const company = await context.createEntity('companies', {
        company_name: 'Test Company'
      });
      // ...seed the contract, materialize its recurring service periods and
      // create a client_billing_cycles row; billingCycleId is that row's id.

      // Act - Execute business workflow (the helper selects due recurring work
      // for the billing cycle, as Automatic Invoices does, then generates)
      const invoice = await generateInvoiceForCycle(billingCycleId);

      // Assert - Verify complete workflow results
      expect(invoice.total).toBeGreaterThan(0);
      expect(invoice.tax_amount).toBeDefined();
    });
  });
});
```

### E2E Test Template

```typescript
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { setupE2ETestEnvironment, E2ETestEnvironment } from '../utils/e2eTestSetup';

describe('Companies API E2E Tests', () => {
  let env: E2ETestEnvironment;
  let createdCompanyIds: string[] = [];

  beforeAll(async () => {
    env = await setupE2ETestEnvironment({
      companyName: 'E2E Test Company',
      userName: 'e2e_test_user'
    });
  });

  afterAll(async () => {
    // Clean up created resources
    for (const id of createdCompanyIds) {
      try {
        await env.apiClient.delete(`/api/v1/companies/${id}`);
      } catch (error) {
        // Ignore cleanup errors
      }
    }
    await env.cleanup();
  });

  describe('Authentication', () => {
    it('should reject requests without API key', async () => {
      const response = await env.apiClient.get('/api/v1/companies');
      expect(response.status).toBe(401);
    });
  });

  describe('CRUD Operations', () => {
    it('should create a company', async () => {
      const response = await env.apiClient.post('/api/v1/companies', {
        company_name: 'New Company'
      });

      expect(response.status).toBe(201);
      expect(response.data.company_name).toBe('New Company');

      createdCompanyIds.push(response.data.company_id);
    });
  });
});
```

## Key Principles

### 1. Tests Should NOT Be Colocated by Default
- Use centralized test directories (`server/src/test/`)
- Only colocate in rare cases where test is deeply coupled to implementation
- Exception: Small utility functions that are rarely changed

### 2. Mirror Source Structure Within Test Directories
- Use subdirectories to organize by feature area
- Example: `test/unit/components/` for component tests
- Example: `test/e2e/api/` for API endpoint tests

### 3. Use Clear, Descriptive File Names
- Include `.e2e` suffix for E2E tests
- Include `Integration` or `<Purpose>` for integration tests
- Split complex features with underscore: `feature_aspect.test.ts`

### 4. Split Large Test Suites
- When test file exceeds 500 lines, split by concern
- Use underscore naming: `billingInvoiceGeneration_tax.test.ts`
- Keep related tests together: `feature_core.test.ts`, `feature_edgeCases.test.ts`

### 5. Follow the Test Type Hierarchy
- Start with unit tests (fast, isolated)
- Add integration tests (multi-component)
- Use infrastructure tests for complete workflows
- E2E tests for full API/user flows

### 6. Use Appropriate Test Utilities
- **Unit:** `vi.mock()` for mocking dependencies
- **Integration/Infrastructure:** `TestContext.createHelpers()` for database setup
- **E2E:** `setupE2ETestEnvironment()` for full environment setup

### 7. Database Testing Best Practices
- Always filter by tenant in all queries
- Clean up test data in `afterEach` or `afterAll`
- Use transactions where possible for isolation
- Ensure tests can run in any order
- For REST/E2E suites that need real HTTP semantics:
  - Spin up a lightweight HTTP server (e.g. Node's `http.createServer`) that delegates incoming requests to the Next.js route handlers using `NextRequest`.
  - Use `ApiTestClient` (or similar API helper) to exercise the endpoints the same way the product does, including headers, auth, and query parameters.
  - Manage the server lifecycle in `beforeAll`/`afterAll` so the listener is available across tests and shut down cleanly.
- When the test flow requires overlaid storage/migration behavior without a running application:
  - Ensure required tables exist by inspecting the schema and creating or altering tables as needed inside the test setup.
  - Create or update database roles (e.g. `app_user`) and grant privileges so the real connection pool can authenticate exactly as the application would.
- For isolation between tests while still hitting the live handlers:
  - Use `TestContext.createHelpers()` to wrap each test in a database transaction; perform per-test seeding after `beforeEach()` so every test sees a clean, consistent state.
  - If tests need to override service configuration (quotas, limits, etc.), use `vi.spyOn` to swap implementations temporarily, and restore them in `finally` blocks.

### 8. Mock External Dependencies
- Mock external APIs (email providers, payment gateways, etc.)
- Use `vi.mock()` for module-level mocks
- Create reusable mock fixtures in `test/mocks/`

### 9. Test Naming Conventions
- Describe what is being tested: `describe('MyService')`
- Use "should" statements: `it('should return correct value')`
- Be specific about scenarios: `it('should throw error for invalid input')`

### 10. Assertion Best Practices
- Use descriptive assertions: `expect(result.name).toBe('expected')`
- Test both happy path and error cases
- Verify side effects (database changes, API calls, etc.)
- Use `toThrow()` for error testing

### 11. Use Updated Billing Terminology
- Refer to billing `contract lines` and `contracts` instead of the legacy `plans` and `bundles`.
- When bringing in legacy helpers (e.g., `createFixedPlanAssignment`), alias them to the new naming in your test files so intent stays aligned with the schema.

## Diagnosing interrupted unit and integration runs

The full server unit and Tier-1/full integration jobs retain a JSONL progress
journal alongside the final JSON test results. Download `server-unit-execution`
or `server-integration-execution` from the workflow's artifacts. A journal without
`run-finished` is incomplete. Even a `run-finished` event is only diagnostic:
release readiness still requires successful process exit and reconciled final
execution results.

To capture the same evidence locally from `server/`, add the reporter to the
normal Vitest command:

```sh
TEST_PROGRESS_PATH=/tmp/alga-test-progress.jsonl npx vitest run <test-paths> \
  --reporter=default --reporter=../scripts/lib/vitest-progress-reporter.mjs
```

Each event records a run ID, sequence, timestamp and module/test identity. Find
modules with `module-queued` and no corresponding `module-finished`; collection
or setup may have stalled before the first assertion. Within those modules,
`test-ready` without `test-finished` narrows the investigation further. Readiness
also occurs for skipped tests and does not prove that assertions executed.
Worker events can be buffered, so the last completed test is not necessarily
the cause of a hang. Preserve the original job and its logs while reproducing
the unfinished module with the same shuffle seed and environment.

Each process must use its own output path. Starting a new run replaces the old
journal to prevent stale completion from being mistaken for current evidence.
The reporter excludes test console output, error payloads and environment dumps.
Its regression tests run the installed Vitest 3 and 4 binaries, exercise passing,
failing and skipped cases, then deliberately kill a worker stuck during import
and verify that partial evidence survives without a fabricated completion.

## Additional Resources

- [Test discovery and execution evidence](./test-execution-evidence.md) - Run and extend the reconciled workspace database lane
- [Vitest Documentation](https://vitest.dev/)
- [Testing Library Documentation](https://testing-library.com/)
- [Contact API E2E Test Plan](../archive/contact-api-e2e-test-plan.md) - Example E2E test implementation
- [Inbound Email Testing Guide](../inbound-email/development/testing.md) - Email workflow testing examples


## Service, SDK and EE library execution lanes

Run `node scripts/run-additional-workspace-tests.mjs workspace-unit` from the
repository root for the unit suites under `services/email-service`,
`services/workflow-worker`, `sdk` and `ee/server/src/lib`. The corresponding
`workspace-runtime` lane runs their `*.integration.test.*` / `*.integration.spec.*`
suites against actual services. The S3 bundle store suite requires an isolated
MinIO endpoint and the `STORAGE_S3_*` configuration; the Temporal worker suite
starts and tears down its own SDK test server. See
`.github/workflows/workspace-tests.yml` for the complete service setup.

Both lanes independently inventory candidate files, collect actual Vitest file
and test identities, execute them, and reconcile results. Any omitted file,
failed assertion, skip/todo, empty mandatory collection or missing report fails
the command. Optional positional file filters are recorded as partial coverage;
CI invokes the full lanes. Evidence, raw results, collection manifests and
interrupted-run diagnostics live in `test-results/<lane>/` and are uploaded even
on failure. Tests should resolve fixture resources relative to their own module,
or explicitly establish a working-directory contract if that is what they test.

These lanes close specific collection gaps. They do not constitute the complete
repository-wide test inventory: remaining runners and manual exclusions still
need explicit reconciliation. Likewise a passing job becomes a merge gate only
when its check is registered in the effective repository rules.


## Full server unit suite shards

CI runs the full server unit suite with coverage across up to seven shards and one
merge job (`server-unit` and `server-unit-complete` in
`.github/workflows/unit-tests.yml`). `scripts/run-server-unit-shard.mjs` collects
the complete inventory, takes the shard's partition with
`scripts/lib/test-sharding.mjs`, proves `server/vitest.server-unit-shard.config.ts`
selects exactly that partition, and runs it with `fileParallelism=true` and a
fresh fork per file. The test inventory the verifier checks against the JSON
report (`collected-tests.json`) is what each file reported for itself once its
fork had imported it, the progress reporter's `module-collected` event, read
back from the journal after the run. It used to come from a separate
`vitest list` pass that imported the whole partition a second time, about
seven minutes of every shard on CI; the two file-only passes that prove the
partition are cheap and stay. The infrastructure, tier-1 integration and
workspace runners take their inventories from the same event. Each file gets its own process,
so worker state never carries across files; the processes run in parallel because
recycling them serially spent about forty minutes on spawn gaps for ten minutes
of assertions.

Ask for that recycling with **`VITEST_RECYCLE_FORKS=1`, not
`--poolOptions.forks.singleFork=false`**. Vitest forwards only a whitelist of CLI
options into project configs and `poolOptions` is not on it, so ever since
`server/vitest.config.ts` grew its jsdom/node projects the CLI form is accepted
and ignored — the run silently serializes into one fork. The config reads the
environment variable instead, which every project inherits. The real-Vitest check
in `scripts/tests/vitest-worker-isolation.test.mjs` pins both halves with worker
PIDs: the CLI form reuses one process under projects, the env switch recycles. Inspect `module-queued` without `module-started` in a shard's progress
journal as an import/setup stall, not a completed test or an assertion timeout.

Each shard uploads `server-unit-shard-<n>` with its collection manifests, JSON
report, progress journal, evidence and a Vitest blob report carrying its coverage
map. `scripts/merge-server-unit-shards.mjs` re-verifies every partition against
its raw report, requires the partitions to tile the shared inventory exactly, and
lays the merged manifests out where the single full run left them; `vitest run
--merge-reports` then replays the blobs into one JSON report and one lcov report.
`server-unit-execution` and `server-unit-aggregate` keep their previous layout,
with `shard-aggregate.json` recording the partition verdict.
`scripts/tests/server-unit-shards.test.mjs` drives the whole sequence over an
isolated fixture repository.

The server unit planner chooses the tests before it sizes the matrix. Full runs
target 26 worker-minutes per runner with up to seven runners. Partial runs keep
the 30-minute target and six-runner limit. Each runner uses four workers.

For a full run, the planner freezes the latest available file timings from the
verified main baseline in the plan. The plan digest covers these measurements,
so every shard and the merge job use the same inputs. Timings in this field
affect placement only. Partial runs, local runs and plans without observations
use the committed weights in `scripts/server-unit-durations.json`.

The partitioner assigns the heaviest file first and sends each subsequent file
to the lightest shard so far. It uses the median for files without a measurement.
If neither source supplies weights, the partitioner splits sorted files by
position modulo the shard count.

The integration lane's four shards balance the same way from
`scripts/integration-durations.json`, read by the tier-1 runner and by the
integration gate. Refresh a lane's file whenever its shards drift apart again,
and commit it:

```bash
node scripts/update-shard-durations.mjs server-unit   # GITHUB_TOKEN or a logged-in gh
node scripts/update-shard-durations.mjs integration
```

Both the shards and the merge step run coverage through
`scripts/lib/vitest-coverage-provider.mjs` (`--coverage.provider=custom`), the
stock v8 provider with its untested-file crawl moved to the merge. Stock v8
has every shard glob the whole `coverage.include` tree, transform and parse the
files its partition never loaded, and print a "Failed to parse" line for each
package or shared source Vite does not transform — four crawls and four copies
of the noise for maps the merge only adds together. A shard now remaps the
modules it loaded and renders no report; the merge adds the four maps, crawls
the files no shard loaded once, and renders the same report the stock provider
produced. Pass both provider flags to any local `--merge-reports` replay of CI
blobs, or the stock provider will render the loaded modules alone.

To reproduce one shard locally from the repository root on a clean checkout:

```sh
GITHUB_SHA=$(git rev-parse HEAD) SERVER_UNIT_SHARD_INDEX=2 SERVER_UNIT_SHARD_TOTAL=4 \
  SKIP_DB_TESTS=1 DB_USER_ADMIN= DB_PASSWORD_ADMIN= node scripts/run-server-unit-shard.mjs
```

### Financial state-model regression

`packages/billing/tests/financialStateModel.db.test.ts` runs in the workspace database lane. It creates two isolated tenants per example and drives real finalization, credit grants/application, payment ingestion through the mapping ledger, payment replay/reversal, and voiding. Expected cash and credit balances are calculated independently of production balance helpers. Both tenants are checked after every operation, including rejected requests.

The default property seed is `20260906`, with 100 generated sequences of up to 25 operations. Fast-check reports the seed and shrinking path on failure; the runner JSON preserves that failure output. Retain useful minimized examples under `packages/billing/tests/fixtures`, then execute them as permanent deterministic cases. The saved payment-credit counterexample proves that prior cash must reduce the credit cap.

Run the complete mandatory lane from the repository root with the isolated test database environment configured:

```sh
node scripts/run-workspace-db-tests.mjs
```

For a focused local replay, from `server` with the same database environment:

```sh
FINANCIAL_MODEL_SEED=20260906 FINANCIAL_MODEL_PATH='0:0:2:0:2:3:8:7:7:7:7:7:7:9:7:8:8:8:5:5:5' ../node_modules/.bin/vitest run --config vitest.workspace-db.config.ts ../packages/billing/tests/financialStateModel.db.test.ts -t 'generated two-tenant'
```

The workspace configuration bootstraps a disposable database: use only the owned test database, and serialize local DB suites. The model preserves real transactions but wraps each example in a rollback transaction; it does not prove concurrent commit behavior. The separate `creditDrawdownConcurrentApply` and `invoiceCreditReversalConcurrency` infrastructure suites exercise real competing connections. Authentication and external event/provider delivery are explicit seams covered by their respective browser/service suites.
