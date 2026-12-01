# Implementation notes

Inspect ticket permission checks, SLA audit log, ticket history and existing correction or idempotency patterns. Reuse current tenant-scoped persistence and make any migration additive. Capture only data relevant to the correction.

Can land independently. The later apply card enforces the guard and writes the record atomically with the ticket update.
