# Releasing the emulator packages

`@alga-psa/emulator-host` and `@alga-psa/emulator-stripe` are published by
[`publish-emulators.yml`](../../.github/workflows/publish-emulators.yml) through
npm trusted publishing. No npm token is stored anywhere. The two packages always
have the same version.

## One-time setup

You need npm publish rights on the `@alga-psa` scope with two-factor
authentication (2FA), and admin rights on the `Nine-Minds/alga-psa` GitHub
repository. You also need npm 11.15.0 or later (`npm --version`), and the release
workflow must already be on `main`.

Before the first release, confirm that the packages may be published under
`AGPL-3.0-only`. A published version cannot be replaced.

Do steps 2 to 4 in one sitting. npm expires a trust configuration that has no
successful publish within two days.

1. In the GitHub repository settings, create an environment named `npm-publish`.
   Add required reviewers. Under deployment branches and tags, allow only the
   `main` branch and tags matching `emulators-v*`.

2. Reserve both names with a placeholder. npm accepts a trusted publisher only
   for a package that already exists. Sign in with `npm login`, then run:

   ```bash
   for name in emulator-host emulator-stripe; do
     dir=$(mktemp -d)
     printf '{"name":"@alga-psa/%s","version":"0.0.0","license":"AGPL-3.0-only","description":"Placeholder that reserves the name. Do not install."}\n' "$name" > "$dir/package.json"
     (cd "$dir" && npm publish --access public)
   done
   ```

3. Trust the workflow for each package. The values are case-sensitive, and npm
   does not check them until the first publish.

   ```bash
   for name in emulator-host emulator-stripe; do
     npm trust github "@alga-psa/$name" --file publish-emulators.yml \
       --repo Nine-Minds/alga-psa --env npm-publish --allow-publish
   done
   ```

   `npm trust list <package>` shows the result. To change one, revoke it with
   `npm trust revoke <package> --id=<id>` and create it again.

4. Release `0.1.0` as described below. The manifests already carry that version,
   so no pull request is needed.

5. For each package on npmjs.com, open Settings, then Publishing access, and
   choose "Require two-factor authentication and disallow tokens". Then
   deprecate the placeholder:

   ```bash
   for name in emulator-host emulator-stripe; do
     npm deprecate "@alga-psa/$name@0.0.0" "Placeholder. Install 0.1.0 or later."
   done
   ```

## Each release

1. In a pull request, set the same `version` in
   `packages/emulators/host/package.json` and
   `packages/emulators/stripe/package.json`. If the minor version changed, also
   update the `@alga-psa/emulator-host` range in the Stripe manifest (`^0.1.0`
   does not accept `0.2.0`). Refresh the lockfile with
   `npx -y npm@11 install --package-lock-only`, check that only the emulator
   entries changed, and merge.

2. Optional: rehearse. In GitHub Actions, run "Publish emulator packages" from
   `main` with the version and `dry_run` on. It tests and packs, and publishes
   nothing.

3. Tag the merged commit and push the tag:

   ```bash
   git fetch origin
   git tag emulators-v0.1.0 <merged commit>
   git push origin emulators-v0.1.0
   ```

   The `verify` job tests and packs the packages. Approve the `npm-publish`
   environment to let the `publish` job upload those tarballs.

4. Confirm both versions, and their provenance, on npmjs.com:

   ```bash
   npm view @alga-psa/emulator-host version
   npm view @alga-psa/emulator-stripe version
   ```

## If a release fails

- **One package published, the other did not.** Fix the cause, then use "Re-run
  failed jobs". The publish job skips a version that is already on npm with the
  same contents. The tested tarballs are kept for seven days. After that, run
  every job again, which rebuilds them from the tagged commit.
- **"Already published with different contents".** The version on npm was built
  from something else. Release a new patch version.
- **A published version is broken.** Release a new patch version. npm restricts
  unpublishing, and a version number cannot be reused.
- **Authentication errors from `npm publish`.** Compare the trust configuration
  with step 3 of the setup. If it is older than two days and has never published,
  revoke it and create it again.

npm's rules change. Before the first release, check the setup against
[trusted publishers](https://docs.npmjs.com/trusted-publishers) and
[`npm trust`](https://docs.npmjs.com/cli/v11/commands/npm-trust).
