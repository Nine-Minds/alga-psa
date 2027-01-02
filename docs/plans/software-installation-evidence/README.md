# Software installation identity measurement

No authorized redacted raw captures were supplied or found in the checkout. The December 27, 2026 corpus is synthetic, using NinjaOne's raw device software shape and Tactical's raw per-agent software item shape. It covers Windows, Linux and macOS workstation and server scenarios with fictional titles and paths. The architecture cases exercise an optional field whose production coverage is unknown. No external devices or customer payloads were sampled.

Run `node docs/plans/software-installation-evidence/measure.mjs` with Node 22 to reproduce [the results](results.txt). Each provider has nine distinct eligible devices including one complete empty inventory. One incomplete and one failed snapshot per provider are outside the denominator. Four adjacent snapshots per provider reverse the same installations and change a reported size. All nine primary snapshots per provider pass independent reverse-order comparison. A later snapshot changes one of two versions at a shared path. Its unchanged sibling keeps its tuple and the changed version produces a new tuple. These comparisons exercise the matching rules on synthetic observations.

| Provider | Affected devices | Fixture incidence | Duplicate groups | Sizes | Exact repeats | Normalization collisions | Unresolved metadata groups |
| --- | --- | --- | --- | --- | --- | --- | --- |
| NinjaOne | 5 / 9 | 55.6% | 7 | six pairs, one triple | 1 | 1 | 1 |
| Tactical | 5 / 9 | 55.6% | 7 | six pairs, one triple | 1 | 1 | 1 |

For each provider, missing fields across 16 primary observations were version 3 (18.75%), path 10 (62.5%), reported architecture 14 (87.5%), and stable vendor install ID 16 (100%). One observation had a blank publisher (6.25%). No observations omitted the publisher field. One otherwise unreported architecture could be inferred from a path (6.25%). Inferred values do not enter identity.

Each provider's five deliberately distinct groups separate by version alone in three cases, path alone in one, architecture alone in one, and vendor ID alone in none. Version plus path and version plus architecture each separate four. Path plus architecture separates two. Version, path and reported architecture together separate all five. Two distinct versions can share a path, and two installations can share a version and path while reporting different architectures. The normalization and non-identity metadata cases are classified separately based on how the fixtures were constructed.

## Decision

Use a versioned SHA-256 digest of the JSON array [source, version, path, reported architecture] within the asset and catalog title. Keep those fields and compare the original tuple on a digest match. Represent absent fields with null. Preserve the spelling and case of paths. No vendor ID participates because the payloads provide no demonstrated stable identifier. A changed tuple is a removal and addition during full ingest. An explicit installation ID permits a manual correction in place.

Namespace automatic matches by inventory source. Existing provider paths retain complete replacement authority over their mapped assets. When one provider follows another, they retain separate installation IDs and only the latest complete inventory is current. Explicit replacement can retain a known row by ID. A legacy row has no reliable source attribution. Prefer its exact known tuple when uniquely supported by a complete snapshot. A sparse legacy row can be promoted only when its known fields agree with exactly one observation and there is evidence beyond the title. Retiring an unresolved current legacy row preserves it for review without attributing its metadata to a new install.

Collapse exact repeats. Resolve conflicting non-identity metadata deterministically from supplied values, report it, and preserve stored non-identity metadata when an observation omits it. Explicit manual nulls clear fields, including identity fields on a targeted edit. Failed or incomplete snapshots leave the stored inventory untouched.
