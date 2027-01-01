# Plan: separate CE and EE email-service images

Ticket: alga-2027-0003950. Follow-up to #5247 and nm-kube-config #112.
Line references: alga-psa `327898c4b8`, nm-kube-config `09ae356`.

## Root cause

One Dockerfile makes both editions, and a build argument that defaults to CE decides which one. The choice made at build
time (`INCLUDE_EE`) and the choice made at run time (`EDITION`) are independent, and nothing checks that they agree.

| Card finding | Status | Evidence |
| --- | --- | --- |
| 1. EE code is published in the one shared image | Confirmed | `services/email-service/Dockerfile:95-99` copies `ee/packages/email-conversations` when the argument is set. All three Argo templates set it and push to Harbor and GHCR under `email-service`: `email-service-build-workflow.yaml:116`, `email-service-ci-cd-hosted-workflow.yaml:305-306,318`, `email-service-ci-cd-sebastian.yaml:251-252,264`. The public tag `86d688f` is built from a commit that contains #5247. |
| 2. Omitting the argument gives an image that crashes under `EDITION=enterprise` | Confirmed by running it | Default build, started with `EDITION=enterprise`: `ERR_MODULE_NOT_FOUND .../email-conversations/src/registration.js`, exit 1. With `community` the same boot module succeeds. Code: `src/conversationInboundBoot.ts:4-7`, `src/index.ts` `start()` catch. |
| 3. Enterprise E2E never runs the EE path | Confirmed | `e2e-fresh-install-tests.yaml:155-158` builds one image without the argument. `docker-compose.e2e-ee.yaml` has no `email-service` entry, so the resolved Enterprise stack keeps `EDITION=community` from `docker-compose.ce.yaml:300`. |

The default build has no `/app/ee` and no compiled EE module, so today's Dockerfile already yields a clean CE image.

### Traps found while checking

- **The production overlay undoes the edition.** `docker-compose.prod.yaml:65-67` sets the email-service `dockerfile`
  again. With `base + ee + prod` (documented in `docker_compose.md:60`), Compose resolves to the CE Dockerfile even when
  the EE overlay names another one. Today only the merged `INCLUDE_EE` argument saves it.
- **`docker-compose.imap.ce.yaml:83`** uses `EDITION: ${APP_EDITION:-community}`. `APP_EDITION=enterprise` crashes it.
- **Old Argo templates plus the new CE Dockerfile would deploy CE to production.** An undeclared build argument is only
  a warning, so the image builds, is deployed with `edition: enterprise`, and crashes.
- **New GHCR packages start private.** Appliances pull without credentials.
- **Appliance releases store the repository and the tag separately.** The repository comes from `profileValues`; the tag
  comes from `images.emailService` (`setup-engine.mjs:1027`, `appliance-status.yaml:1188`). Updating one without the
  other gives `ImagePullBackOff`.

## Design

Two Dockerfiles, matching `Dockerfile` / `ee/server/Dockerfile`:

- CE: `services/email-service/Dockerfile` -> `email-service-ce`
- EE: `ee/email-service/Dockerfile` -> `email-service-ee`

The file name selects the edition, so there is no argument or `--target` to forget. The E2E matrix and build records
already key on `dockerfile`. The cost is duplicated build steps; a parity test holds the two files together.

The Kubernetes Deployment, Helm release, Compose service and `images.emailService` key all keep the name `email-service`.
Only image names change. The old `email-service` repository gets no new tags; existing tags stay, for rollback.

## Changes: alga-psa

1. **CE Dockerfile.** Remove the EE bind-mount step. Keep a guard: `ARG INCLUDE_EE`, and fail the build with a message
   naming the EE Dockerfile if it is set. After the build, fail if `/app/ee` or compiled `email-conversations` exists.
2. **EE Dockerfile.** Same steps, plus an unconditional `COPY ee/packages/email-conversations/` before the build.
   Set `ENV EDITION=enterprise` in the runtime stage. After the build, run
   `scripts/verify-email-conversation-runtime.mjs email-service`. This is needed because the `include` in `tsconfig.json`
   silently ignores a missing file.
3. **`conversationInboundBoot.ts`.** If the entry module itself is missing, throw an error saying this is the CE image and
   to use `email-service-ee`. Rethrow every other error unchanged, including a missing nested module. Still exit 1: running
   without the matcher would misfile vendor replies. Log one line when registration succeeds.
4. **Compose.**
   - `docker-compose.ee.yaml:383-385`, `docker-compose.prebuilt.ee.yaml:307-309`: EE Dockerfile, no argument.
   - `docker-compose.prod.yaml:65-67`: delete the `build` block; the edition overlay supplies it.
   - `docker-compose.imap.ce.yaml:83`: `EDITION: community`.
   - `docker-compose.ce.yaml`, `docker-compose.prebuilt.ce.yaml`: no change. Prebuilt stacks still build locally.
5. **Helm and appliance.**
   - `ee/helm/email-service/values.yaml`: default repository `email-service-ee` (the chart is EE only and defaults to
     `edition: enterprise`). Fail the render if an `email-service-ce` repository is paired with an enterprise edition.
   - `ee/appliance/flux/profiles/single-node/values/email-service.single-node.yaml:12`:
     `ghcr.io/nine-minds/email-service-ee`.
   - The CE chart in `helm/` does not deploy email-service, so there is nothing to change there.
   - Update the image list in `ee/appliance/docs/registry-metadata-design.md:18`.
6. **E2E.**
   - Matrix: add `email-service-ee` (EE Dockerfile, `alga-e2e-test-email-service-ee:latest`).
   - `docker-compose.e2e-ee.yaml`: give `email-service` that image and `EDITION: enterprise`.
   - In the "Acquire and verify candidate images" step, select the record name by edition, as `SERVER_ARCHIVE` does, in
     the acquire loop, the verify loop and the manifest script.
   - Service lists: `scripts/lib/browser-artifact-manifest.mjs:25`, `scripts/lib/release-test-evidence.mjs:196`,
     `scripts/wait-for-candidate-images.mjs:30`, and the tests and fixtures that repeat them
     (`cleanup-candidate-images`, `compiler-warmup`, `release-provider`).
   - After start, check in both editions that `/ready` passes, `EDITION` is as expected, and the EE module is present
     (EE) or absent (CE). The start step does not wait for health today, so a crash would surface late.

## Changes: nm-kube-config (separate PR)

1. **Three build templates.** EE: use `ee/email-service/Dockerfile` if the checkout has it, otherwise the old file with
   `INCLUDE_EE=true`; push `email-service-ee`. CE: build `services/email-service/Dockerfile` with no argument; push
   `email-service-ce`. Both work on commits from before and after the split. A CE failure is reported but does not block
   the EE deploy. Deploy steps set the repository to `email-service-ee`.
2. **Values.** `email-service/{hosted,prod,sebastian}.values.yaml`,
   `clusters/eu-fra/06-runtime/alga/email-service-values.yaml:5`, and the image check in
   `clusters/eu-fra/scripts/deploy-alga.sh:166`.
3. **Appliance pointer update** (`alga-appliance-release-pointer-update.yaml:317` and its dev copy). Read the repository
   from the source release's `profileValues`, so old and new configs both resolve to the image they will pull.
4. **Config publish.** Fail if the carried-over `images.emailService` tag does not exist in the repository named by the
   new `profileValues`.
5. **Production promotion** (`alga-psa-build-migrate-deploy.yaml:684`). Accept a running `email-service` or
   `email-service-ee`, and check the tag in the repository the release will use.
6. Extend `test_coordinated_release.py`. Leave the historical `talos/appliance-*` snapshots alone.

## Rollout order

1. Merge and apply the nm-kube-config templates. They still build today's `main` correctly.
2. Build once. Make both new GHCR packages public and check an anonymous pull.
3. Merge alga-psa. If step 1 was missed, the CE guard fails the build instead of deploying the wrong image.
4. Deploy sebastian, then hosted, then EU with an `email-service-ee` tag.
5. Publish the next appliance release through the coordinated workflow, so config and tag move together.

Rollback: redeploy the previous tag with the repository set to `email-service`. There is no database change.

## Edge cases

| Case | Expected |
| --- | --- |
| CE image, `EDITION=enterprise` or `ee` | Exit 1 with a message naming the correct image |
| CE image, `EDITION` unset or `community` | Boots |
| EE image, `EDITION` unset | Boots as enterprise (image default) |
| EE image, `EDITION=community` | Boots with no EE registration |
| EE image with a missing nested dependency | Original error, not the "wrong image" message |
| Argo build of a commit from before the split | Correct CE and EE images |
| Appliance on an old release updating to a new one | Repository and tag change together |

## Regression tests

| Test | Fails today because |
| --- | --- |
| Build CE with `INCLUDE_EE=true`: build fails | It succeeds and includes EE code |
| Build EE with no arguments, boot with `EDITION=enterprise`: matcher registered | No such image; the default build crashes |
| CE image under `EDITION=enterprise`: exit 1, message names `email-service-ee` | Raw `ERR_MODULE_NOT_FOUND` |
| Boot unit test: missing entry is translated, missing nested module is not | No translation exists |
| Resolve `base + {ce,ee} + {none,prod}`, prebuilt and imap stacks: Dockerfile matches `EDITION` | No EE Dockerfile; imap follows `APP_EDITION` |
| Resolve both E2E stacks: image and `EDITION` match the lane | Enterprise resolves to `community` and the shared image |
| `browserArtifactServices('enterprise')` has `email-service-ee` and not `email-service`; community is the reverse | One shared name |
| Render the chart with appliance values: EE repository; CE repository with enterprise edition fails | Shared repository, no check |
| Dockerfile parity: files differ only in the listed edition lines | No second file |
| Argo: EE build never pushes to a CE or shared name; pointer update follows `profileValues` for old and new manifests | Shared name is hard-coded |

Compose tests go beside `scripts/tests/compose-port-exposure.test.mjs`, which already resolves these stacks in CI.

## Verification

1. Build both images. List EE paths in each, and boot each with `community`, `enterprise` and unset.
2. On this workspace, rebuild `email-service` from the EE overlay; check `/ready` and the registration log line.
3. With GreenMail and two Pro-tenant conversations, send a vendor reply and confirm it lands in the right conversation.
   Repeat on the CE stack and confirm normal ticket threading.
4. Full E2E workflow green in both editions, including the inbound email journey.
5. Argo: dry-run the appliance publish, then one sebastian build and deploy before hosted.

## Decisions needed

1. **Names.** Recommended: `email-service-ce` and `email-service-ee`, matching `alga-psa-ce`/`-ee`. Alternative: keep
   `email-service` for CE. That reuses a name whose existing tags contain EE code.
2. **Existing public tags that contain EE code.** Recommended: leave them until production, EU and appliances have moved,
   then decide on deletion. Appliances pinned to those tags would fail to pull if they were deleted now.
3. **Where CE is published.** Recommended: from the release build and the hosted pipeline, with sebastian building EE
   only. Nothing in either repository pulls a published CE image today.
4. **E2E depth.** Recommended: run the existing inbound journey against the EE image plus the boot checks here, and cover
   vendor-reply routing by manual verification. Alternative: add an Enterprise vendor-reply journey to this card.

Out of scope: workflow-worker, which also copies EE code into a shared public image.
