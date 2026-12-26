# @alga-psa/cli

Alga command line interface. Thin wrapper that delegates to SDKs.

Usage:

```
npx @alga-psa/cli create extension my-ext
npx @alga-psa/cli create extension my-ui --template ui-gallery --dir ./apps
```

Commands (initial):
- `create extension <name>` – scaffold a client extension project.
- `pack` – package an extension (coming soon).
- `extension publish <dir|bundle.tar.zst> [--signature <file>]` – publish to an Alga server. `--signature` needs the packed bundle file that was signed.
- `sign <bundle> --key <ed25519-private-key.pem>` – write `<bundle>.SIGNATURE`. See `ee/docs/extension-system/security_signing.md`.
