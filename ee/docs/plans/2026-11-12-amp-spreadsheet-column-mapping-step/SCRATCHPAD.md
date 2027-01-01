# Scratchpad — remember column mappings, keep repeated Excel columns

- (2026-12-29) Captain's decision: the 2026-11-12 plan predates PRs #5006, #5059 and #5114. Do only what is genuinely new and do not replace existing code. The earlier scope (F001-F030) is withdrawn.
- (2026-12-29) Withdrawn from PR #5179: the new `/api/migrations/spreadsheet` and `/api/migrations/spreadsheet/inspect` routes, the mapping request header, the single-request upload, the extracted `MappingGrid`, the ban on two columns sharing a field, always-visible link fields, and the new validation result shapes.
- (2026-12-29) Not needed: a header check before the job is created. The dialog sends only headers read from the file, and the converter already refuses unknown ones.
- The save action passes a literal timestamp in `ON CONFLICT` because Citus rejects `CURRENT_TIMESTAMP` there. Keep that.
