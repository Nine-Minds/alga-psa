# Private OIDC (Keycloak) target allowlist

Keycloak settings entered by a tenant under **Settings → Security → Single Sign-On** make the application server contact the address they name, both when they are saved and at sign-in. By default that address must be HTTPS and every DNS answer must be public. `OIDC_PRIVATE_TARGET_ALLOWLIST` is the deployment-only exception for a realm on a private network.

## Upgrade impact

Before this guard, any `http` or `https` address was accepted. After upgrading:

| Saved tenant realm | Result | Action |
| --- | --- | --- |
| Public HTTPS | No change | None |
| HTTPS on a private address, including split DNS | Keycloak sign-in fails | Add the exact host to the allowlist before upgrading |
| Plain HTTP | Keycloak sign-in fails | Move the realm to HTTPS. The allowlist does not permit HTTP, because the client secret would travel unencrypted |
| HTTPS on loopback, link-local or CGNAT | Keycloak sign-in fails | Move the realm to a public or allowlisted private address |

Password sign-in keeps working unless a tenant's policy requires SSO, so contact those tenants first.

Deployment-level `KEYCLOAK_*` settings are controlled by the operator and are not restricted: they may still point at an internal HTTP address.

## The value

A comma-separated list of **exact hostnames or IP literals**. Wildcards, URLs, ports, paths and CIDR ranges are not supported. Empty or unset (the default) means no private target is allowed. An invalid value makes every tenant OIDC request fail.

```dotenv
OIDC_PRIVATE_TARGET_ALLOWLIST=keycloak.internal.example,10.40.8.12
```

A listed host may resolve to RFC 1918 IPv4 or IPv6 unique-local addresses. Loopback, link-local and metadata, CGNAT and reserved addresses stay blocked. HTTPS is still required, and the certificate must be trusted by Node (`NODE_EXTRA_CA_CERTS` for a private authority).

Keycloak's discovery document names a `token_endpoint`. It goes through the same checks, so if Keycloak advertises a different internal host there, list that host too or correct Keycloak's hostname settings.

## Deployment configuration

Only the application server reads the variable.

- **Docker Compose:** set `OIDC_PRIVATE_TARGET_ALLOWLIST` in the deployment `.env` and recreate `server`.
- **Helm:** set `oidc.privateTargetAllowlist` in the application chart values and roll out the application.
- **Appliance:** set `oidc.privateTargetAllowlist` in the `alga-core` release values. Keep it in the operator-managed release source so a channel update does not remove it.

## Before deploying: count affected realms

Tenant realm URLs live in the secret store, not the database. For the filesystem secret provider, run this where the application runs, so DNS answers match what the server sees. `SECRET_FS_BASE_PATH` is the provider's base directory.

```sh
node -e '
const fs = require("fs"), path = require("path"), dns = require("dns/promises"), net = require("net");
const nonPublic = new net.BlockList();
for (const [ip, bits] of [["0.0.0.0",8],["10.0.0.0",8],["100.64.0.0",10],["127.0.0.0",8],["169.254.0.0",16],["172.16.0.0",12],["192.168.0.0",16],["224.0.0.0",3]])
  nonPublic.addSubnet(ip, bits, "ipv4");
for (const [ip, bits] of [["::",96],["fc00::",7],["fe80::",10],["ff00::",8]]) nonPublic.addSubnet(ip, bits, "ipv6");
(async () => {
  const root = path.join(process.env.SECRET_FS_BASE_PATH || "secrets", "tenants");
  const counts = {};
  for (const tenant of fs.readdirSync(root)) {
    const file = path.join(root, tenant, "keycloak_url");
    if (!fs.existsSync(file)) continue;
    let kind;
    try {
      const url = new URL(fs.readFileSync(file, "utf8").trim());
      const host = url.hostname.replace(/[\[\]]/g, "");
      const answers = await dns.lookup(host, { all: true });
      kind = url.protocol !== "https:" ? "http"
        : answers.some((a) => nonPublic.check(a.address, a.family === 6 ? "ipv6" : "ipv4")) ? "private"
        : "public";
      if (kind !== "public") console.log(tenant, kind, host);
    } catch {
      kind = "unreadable-or-unresolved";
      console.log(tenant, kind);
    }
    counts[kind] = (counts[kind] || 0) + 1;
  }
  console.log(counts);
})();
'
```

With Vault, read `keycloak_url` from each tenant's secret path and apply the same classification. The count checks the saved server URL only, not the `token_endpoint` the realm advertises.

## Diagnosing a refusal

The settings page shows one message for every unreachable or refused realm. The server log carries the reason: `[keycloak-sso] realm verification failed` with `reason` and `hostname` when saving, and `OIDC request to <host> refused: <reason>` in the Auth.js error at sign-in. `blocked_target` means the address or URL is not permitted, and `dns_failure` means the name did not resolve.
