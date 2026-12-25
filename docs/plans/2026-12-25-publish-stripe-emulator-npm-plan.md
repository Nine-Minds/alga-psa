# Publish the Stripe emulator and its host to npm

Status: plan only. Nothing here is implemented or published yet.

## Goal

Another repository can run `npm install --save-dev @alga-psa/emulator-host
@alga-psa/emulator-stripe` and start the Stripe emulator in-process, with no
alga-psa checkout, Docker or registry login. The source stays in
`packages/emulators/`.

Done when both tarballs pass the consumer test in CI and a maintainer can
release them by following the documented steps.

## What the code does today

| Fact | Consequence |
| --- | --- |
| Both manifests are `private`, `0.0.1`, with `types` at `./src/index.ts` | Not publishable; types would be missing from a tarball |
| `exports["."].require` points at `./dist/index.cjs`, but the preset builds ESM only | `require()` is already broken; publishing it would ship a dead path |
| The shared preset sets `dts: false` | No declarations exist |
| The emulator projects' `typecheck` targets do not depend on `^build` | Pointing `types` at `dist/` alone breaks typecheck on a clean checkout |
| `tsc --noEmit` writes `dist/tsconfig.tsbuildinfo` (inherited `incremental` plus `outDir`) | `files: ["dist"]` can ship a 900 kB build cache |
| `controlApi` serves `../console` relative to its own file | Works from a tarball if `dist/` and `console/` stay siblings |
| Host types mention `express` types (`Router`, `Express`) | `@types/express` must be a runtime dependency |
| The root `LICENSE.md` puts this code under AGPL-3.0; neither package has a licence file | Each tarball needs its own |
| Neither name exists on npm; `@alga-psa/client-sdk` and `@alga-psa/extension-runtime` do | The scope is ours, but the first publish needs a bootstrap (section 5) |

The approach was prototyped in a scratch copy outside the repository. Two
packed tarballs installed into a clean directory, typechecked under `nodenext`
and `bundler` with `skipLibCheck: false`, and served the console and catalog. A
Checkout session completed, and the official SDK verified the webhook. The
existing 28 host and 39 Stripe tests passed against the changed manifests.

## 1. Package metadata

Common to both packages:

```jsonc
{
  "version": "0.1.0",
  // "private" removed
  "license": "AGPL-3.0-only",
  "type": "module",
  "main": "./dist/index.js",
  "types": "./dist/index.d.ts",
  "exports": {
    ".": { "types": "./dist/index.d.ts", "default": "./dist/index.js" },
    "./package.json": "./package.json"
  },
  "engines": { "node": ">=22.12.0" },
  "repository": {
    "type": "git",
    "url": "git+https://github.com/Nine-Minds/alga-psa.git",
    "directory": "packages/emulators/<host|stripe>"
  },
  "homepage": "https://github.com/Nine-Minds/alga-psa/tree/main/packages/emulators/<host|stripe>#readme",
  "bugs": { "url": "https://github.com/Nine-Minds/alga-psa/issues" },
  "publishConfig": { "access": "public" },
  "scripts": { "prepublishOnly": "npm run build" }  // added to existing scripts
}
```

| Field | `emulator-host` | `emulator-stripe` |
| --- | --- | --- |
| `description` | Host and control API for in-process service emulators | Stripe API and Checkout emulator with signed webhooks |
| `files` | `dist`, `!dist/**/*.tsbuildinfo`, `console` | `dist`, `!dist/**/*.tsbuildinfo` |
| `bin` | `algasim` → `./dist/cli.js` (unchanged) | none |
| `dependencies` | existing four, plus `@types/express` moved from dev | `@alga-psa/emulator-host: ^0.1.0`, `express`, `zod`, plus `@types/express` moved from dev |

npm adds `README.md`, `LICENSE` and `package.json` to every tarball.

- **Version `0.1.0`.** The host API has never had outside users, so stay on 0.x
  like the two SDK precedents. On 0.x, `^0.1.0` accepts patches but not `0.2.0`.
- **Lockstep versions.** Both packages always release at the same version. A
  minor bump must also change the Stripe package's host range.
- **`default`, not `import` and `require`.** ESM only, no `.cjs` file. The
  `default` condition lets `require()` load the ESM build on Node 22.12 or
  later, which was checked.
- **`AGPL-3.0-only`.** `LICENSE.md` names version 3 with no "or later". Each
  package gets a `LICENSE` with the copyright line and the full AGPL-3.0 text.
- **No `module` field.** `exports` covers bundlers, and `main` is already ESM.
- **`repository.url` casing matters.** npm trusted publishing compares it with
  the GitHub repository exactly, so use `Nine-Minds`.

Regenerate `package-lock.json` with npm 11. The diff should touch only the two
package entries.

## 2. Type declarations

Override `dts` in the two `tsup.config.ts` files. Leave the shared preset alone.

```ts
export default defineConfig({
  ...makeConfig({ addJsExtensions: true }),
  // The root tsconfig is incremental, which tsup's declaration build rejects.
  dts: { entry: { index: 'src/index.ts' }, compilerOptions: { incremental: false } },
});
```

- **Why not the preset.** Every prebuilt package uses it, and it sits outside
  the Nx `production` inputs, so a change there would not invalidate cached
  builds. The `tsup.config.ts` files are project inputs.
- **Why one bundled `index.d.ts`.** Per-file declarations would keep
  extensionless relative imports, which fail under `nodenext`. The bundle has no
  relative imports, and still imports `@alga-psa/emulator-host` by name.
- **Cost.** About 2.5 seconds per package build.

Workspace code must keep resolving types from source, so a clean checkout can
typecheck without building. Use the existing convention for prebuilt packages,
`paths`:

```jsonc
"@alga-psa/emulator-host": ["packages/emulators/host/src/index.ts"],
"@alga-psa/emulator-stripe": ["packages/emulators/stripe/src/index.ts"]
```

Add these to `tsconfig.base.json` and to `ee/server/tsconfig.json`, which
replaces the inherited `paths` and typechecks integration tests that import the
host. `server/tsconfig.json` also replaces `paths` but excludes `src/test`, so it
needs no entry. Without the mapping, Stripe's typecheck fails with TS2307 when
the host is not built. With it, both typecheck and build pass with no host `dist`.

## 3. Console assets

No code change. `buildControlApp` resolves `../console` from the running file:

```
node_modules/@alga-psa/emulator-host/
  dist/controlApi.js     → ../console
  console/index.html
```

This depends on `bundle: false` keeping `controlApi.js` directly under `dist/`,
and on `files` listing `console`. The consumer test requests `/` on the control
port and expects the console HTML, so a break in either fails CI.

## 4. Consumer test and CI

### Files

- `scripts/emulator-consumer-test.mjs`: the runner. It is not named `*.test.mjs`,
  so the node-tooling lane does not collect it and start using the network.
- `scripts/fixtures/emulator-consumer/consumer.ts`: the consumer program.
- `packages/emulators/stripe/tests/seededIds.test.ts`: the fast seed test.
- `.github/workflows/emulator-packages.yml`: CI.

### Runner

1. Build host, then Stripe.
2. `npm pack --json` both into an output directory (`--out`, default temporary).
3. Check each file list. It must contain `dist/index.js`, `dist/index.d.ts`,
   `README.md` and `LICENSE`, and for the host `dist/cli.js` and
   `console/index.html`. It must not contain `src/`, `tests/` or
   `*.tsbuildinfo`.
4. Check the manifests: equal versions, not private, and a Stripe host range
   that accepts the packed host version and is not `*`.
5. Create a directory with `mkdtemp` under the OS temp directory. Fail if any
   parent has a `node_modules` or `package.json`.
6. Install both tarballs in one `npm install`, with `stripe@^19.1.0`,
   `typescript` and `@types/node@22`. Installing them together makes the Stripe
   package's host range resolve to the local tarball, not the registry.
7. Assert that exactly one copy of the host is installed.
8. Run `tsc --strict` with `skipLibCheck: false`, under `nodenext` and `bundler`.
9. Run the compiled consumer, then `npx algasim --help`.
10. Remove the directory on success. On failure, keep it and print its path.

### Consumer program

One `run(seed)` function starts a local webhook receiver, then:

1. Starts `EmulatorHost` with only the Stripe emulator, `controlPort: 0` and
   `ports: { stripe: 0 }`.
2. Reads `/control/catalog` and expects exactly `["stripe"]`; reads `/` and
   expects the console.
3. Posts `secretKey`, `webhookSecret` and `webhookTarget` to
   `/control/stripe/seed/config`. Both secrets are long, built with `repeat()`.
4. Creates a Checkout session with the official SDK, using its `host`, `port`
   and `protocol` options.
5. Posts to `<session.url>/pay`, expects 303, then retrieves the session and
   expects `complete`.
6. Verifies the raw body with `stripe.webhooks.constructEvent`, expects
   `checkout.session.completed`, and expects rejection with the default secret.
7. Stops the host and receiver in `finally`, and returns the session and event IDs.

It calls `run(1)`, `run(1)` and `run(2)`. The first two must return identical
IDs, and the third must differ in both. `seededIds.test.ts` makes the same
assertion in the workspace suite, and shows that a receiver deduplicating on
event ID drops the second same-seed run and accepts the distinct-seed run.

### Triggers

`pull_request`, and `push` to `main`, both limited to:

```
packages/emulators/host/**
packages/emulators/stripe/**
packages/build-tools/**
scripts/emulator-consumer-test.mjs
scripts/fixtures/emulator-consumer/**
tsconfig.json
tsconfig.base.json
package.json
package-lock.json
.github/workflows/emulator-packages.yml
.github/workflows/publish-emulators.yml
```

Also `workflow_dispatch`. Use `contents: read`, Node 22, npm 11 and a
15-minute timeout. Do not make this a required check: a path-filtered workflow
that does not start leaves a required check pending.

## 5. Release workflow

`.github/workflows/publish-emulators.yml`:

```yaml
on:
  push:
    tags: ['emulators-v*']
  workflow_dispatch:
    inputs:
      version: { description: Version to release, must match both manifests, required: true, type: string }
      dry_run: { description: Build and test without publishing, type: boolean, default: true }
permissions:
  contents: read
concurrency: { group: publish-emulators, cancel-in-progress: false }
```

There is no `branches` trigger, so a merge cannot start it. The `emulators-v`
prefix keeps these tags apart from the product's `v*` tags.

**Job `verify`** (`contents: read`)

1. Check out with full history. Require the commit to be on `origin/main`.
2. Require the tag or `version` input to equal both manifest versions.
3. `npm ci`, then run the host and Stripe tests and the consumer test with `--out`.
4. Upload the two tested tarballs as an artifact.

**Job `publish`** (`needs: verify`; skipped on a dry run)

- Runs on `ubuntu-latest`. npm does not support OIDC from self-hosted runners.
- Uses `environment: npm-publish` and `id-token: write`. Only this job has the
  permission, and it runs no repository code or `npm ci`.
- Installs `npm@^11.15.0`. Trusted publishing needs npm 11.5.1 and Node 22.14.
- Does not set `registry-url` or `NODE_AUTH_TOKEN`. No npm token exists.
- Publishes the downloaded tarballs, host first, so Stripe never points at a
  missing host. npm adds provenance automatically for a public repository.
- For each package, if the version is already on npm, compares integrity: skips
  on a match, fails on a difference. A half-finished release can then be rerun.

`prepublishOnly` does not run when publishing a tarball. It protects a manual
`npm publish` from a package directory.

### One-time setup for a maintainer

Goes in `packages/emulators/RELEASING.md`. It needs npm publish rights on
`@alga-psa` with 2FA, and admin rights on the GitHub repository.

1. Create the GitHub environment `npm-publish`. Add required reviewers, and
   allow only `main` and tags matching `emulators-v*`.
2. Reserve both names. npm accepts a trusted publisher only for a package that
   already exists. From an empty directory for each name, publish a manifest
   containing only `name`, `version: 0.0.0`, `license` and a `description`
   saying it is a placeholder: `npm publish --access public`.
3. Configure trust, with npm 11.15 or later, for each package:
   ```
   npm trust github @alga-psa/emulator-host --file publish-emulators.yml \
     --repo Nine-Minds/alga-psa --env npm-publish --allow-publish
   ```
4. Release `0.1.0` straight away. npm expires a new trust configuration that has
   no successful publish within two days.
5. In each package's publishing settings, choose "Require two-factor
   authentication and disallow tokens". Deprecate `0.0.0`.

A placeholder is better than publishing `0.1.0` by hand: the first real version
then goes through the workflow and carries provenance.

### Each release

1. In a pull request, set the same version in both manifests, update the Stripe
   package's host range if the minor changed, and refresh the lockfile. Merge.
2. Optionally run the workflow manually with `dry_run` on.
3. Push `emulators-v<version>` on the merged commit, and approve the environment.
4. Confirm both versions and their provenance on npm.

References: [trusted publishers](https://docs.npmjs.com/trusted-publishers),
[`npm trust`](https://docs.npmjs.com/cli/v11/commands/npm-trust). Recheck both
before the first release.

## 6. README for outside consumers

The full guide goes in `packages/emulators/stripe/README.md`, so it ships in the
tarball and shows on npm. `packages/emulators/host/README.md` is a short
description that links to it. `packages/emulators/README.md` gains a "Use from
another repository" section linking to both. The guide covers:

**Start in-process**

```ts
import { randomInt } from 'node:crypto';
import { EmulatorHost } from '@alga-psa/emulator-host';
import stripeEmulator from '@alga-psa/emulator-stripe';

const seed = randomInt(1, 2 ** 31);
const host = new EmulatorHost({
  emulators: [stripeEmulator], controlPort: 0, ports: { stripe: 0 }, seed,
});
const { controlPort, ports } = await host.start();
await host.instance('stripe').controls.runSeeder('config', {
  secretKey, webhookSecret, webhookTarget: 'http://127.0.0.1:3000/webhooks/stripe',
});
// ... await host.stop();
```

It also shows the HTTP equivalent (`POST /control/stripe/seed/config`), the SDK
options that point at the emulator, and completing a session through `/pay`.

**`config` seeder behaviour**

- `webhookTarget` adds a target. It does not replace earlier ones.
- Responses mask both secrets, so keep your own copies.
- Omitting `hostedBaseUrl` clears any earlier value.
- `reset` restores the default secrets and removes targets. Seed again after it.

**Trap: seeded IDs.** IDs come from the host's seeded generator, and the default
seed is always 1. Two fresh hosts with the same seed and the same calls emit the
same session and event IDs. A receiver that deduplicates on event ID and keeps
its database treats the second run as a replay and does nothing. Give each run
its own seed, and log it so a failure can be reproduced.

**Trap: short default secrets.** `sk_test_algasim` and `whsec_algasim` are
shorter than some format checks accept. Set longer ones through `config`, and
use the same values in the application.

**Also stated:** the emulator covers a subset of Stripe, the licence is
AGPL-3.0-only, and the ports have no access control and listen on all
interfaces, so run it only on trusted networks.

## 7. What must keep working

| Consumer | Why it holds | Check |
| --- | --- | --- |
| Other emulators and the suite | Their `*` ranges accept `0.1.0`; npm still links the workspace copies | Every emulator's tests and typecheck; `npm ls` shows links |
| Workspace typecheck | `paths` resolves to source | Typecheck emulators, billing and `ee/server` with both `dist` folders deleted |
| Vitest in `server` and `packages/billing` | Aliases already point at `src/index.ts` | Their existing emulator tests |
| `packages/emulators/msgraph` tests | They read `tsconfig.base.json` paths, so they now load host source instead of `dist` | Run that suite |
| `build-image.sh` | It copies `dist`, `console` and `package.json`, and rewrites every `@alga-psa/emulator-*` range to `file:` whatever the range says | `--stage-only`, then a full image build |
| E2E algasim image | Same staged context; no port, environment or catalog change. It gains only type packages and `.d.ts` files | The E2E workflow's pinned catalog check |
| Node tooling lane | It builds host, then Stripe, through npm workspaces | `scripts/run-node-tooling-tests.mjs` |

No emulator runtime source changes. The `algasim` command, default ports,
default seed and default secrets stay as they are.

### Order of work

1. Manifests, licence files, `tsup` overrides, `paths` and lockfile.
2. Seed test, consumer test and its CI workflow.
3. READMEs and `RELEASING.md`.
4. Release workflow.
5. The checks above, including an image build.

## 8. Out of scope

- Publishing to npm, reserving names or creating the GitHub environment. These
  are maintainer steps after merge.
- Publishing the other emulators or the suite.
- New Stripe API surface: Connect, refunds, disputes or payouts.
- Moving emulators to another repository.
- Changing the default seed or default secrets.
- A bind-address option, or authentication on the control API.
- A CommonJS build, or declarations for other prebuilt packages.
- Automated version bumps or changelogs.

## Risks

| Risk | Mitigation |
| --- | --- |
| **AGPL-3.0 may not suit another repository.** Some organisations ban AGPL even in development dependencies. | The card requires the repository's licence. State it in both READMEs. Changing it is the copyright holder's decision, best made before the first release. |
| **Published versions are permanent.** Unpublishing is restricted, and a version number cannot be reused. | Publish only the tested tarballs, default to a dry run and require environment approval. Fix mistakes with a new patch. |
| **Trust setup is easy to get wrong.** Fields are case-sensitive, unused configurations expire after two days, and npm's rules may change. | Do the setup and first release in one sitting, from `RELEASING.md`. |
| **A partial release** leaves the host published without Stripe. | Host goes first, and reruns skip identical versions. |
| **Versions drift.** If the Stripe range stops matching the workspace host, npm may fetch the host from the registry. | The consumer test checks version equality and the range on every relevant change. |
| **Two host copies in one install** break `instanceof ControlError`, turning control API 4xx errors into 500s. | Lockstep releases. The test asserts a single copy, and the README says to upgrade both together. |
| **Host internals become public API.** The index exports more than consumers need. | Stay on 0.x and document only `EmulatorHost`, the control API and the seeders. |
| **The control API is reachable from the network.** It binds to all interfaces without authentication. | Documented in the README. A bind-address option is a sensible follow-up. |
| **The consumer test depends on the npm registry.** Outages or new dependency releases can fail it. | npm fetch retries and a timeout. A dependency break is worth catching, because consumers would hit it too. |
| **Secret scanners** may flag long fake Stripe keys. | Build them with `repeat()` in tests, and use placeholders in the README. |
