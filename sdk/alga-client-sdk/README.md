# @alga-psa/client-sdk

Client SDK for building Alga extensions. Provides programmatic APIs and command helpers used by the `@alga-psa/cli`.

## Commands (planned)
- createNewProject / createUiProject: scaffold a new extension from templates
- packProject: bundle an extension project
- publish: upload a bundle to the registry
- sign: write a detached Ed25519 signature for a packed bundle (`sign({ bundlePath, keyPath })`)

Use via the CLI: `npx @alga-psa/cli create extension`.
