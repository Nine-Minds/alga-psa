# Release note: saved patterns and Redis outages

## Saved patterns use new matching rules

Patterns that you save in AlgaPSA now run on a matcher whose running time grows in line with the text.
It accepts less syntax than before. The new rules apply as soon as this release is deployed.

**These patterns stop working:**

- Lookahead (`(?=…)`, `(?!…)`) and lookbehind (`(?<=…)`, `(?<!…)`)
- Backreferences (`\1`, `\k<name>`)
- Very long patterns. The limit is 512 characters for inbound email and RMM alert rules, 2,000 for workflow text steps and 1,024 elsewhere.
- Very complex patterns, for example large counted repetitions or more than 50 capture groups

**What happens to a saved pattern that no longer works:**

| Where it is saved | What happens |
| --- | --- |
| Entra exclusion filter | The pattern is ignored. Users it kept out can be imported as contacts. |
| Inbound email rule | The condition does not match, so a rule that skips mail lets it through. |
| RMM alert rule | The rule is skipped, and the next matching rule applies. |
| Service request form field | The field is no longer checked against the pattern. |
| Workflow text step | The step fails and names the pattern. |
| Workflow run redaction | All keys are masked. |

The alert rule list marks an RMM rule whose pattern will not run. Such a rule cannot take a new pattern. To repair one, open
it in the alert rule editor, select **Remove** beside "Legacy message regex", add conditions that match the same alerts, and
save. The rule cannot be saved while the old pattern is still there.

### Before the production release

Run this read-only search on live data as an admin database role. Rewrite the patterns that it lists.

```sql
-- Read-only. Lists saved patterns that use lookahead, lookbehind or backreferences.
-- These stop matching once the bounded matcher is deployed. Run as an admin role before rollout.
-- It cannot find patterns that only exceed a length or complexity limit.
WITH source(area, tenant, id, name, doc) AS (
  SELECT 'RMM alert rule', tenant::text, rule_id::text, name::text, conditions FROM rmm_alert_rules
  UNION ALL SELECT 'Inbound email rule', tenant::text, id::text, name, jsonb_build_array(conditions, action_config) FROM inbound_email_rules
  UNION ALL SELECT 'Entra default filter', tenant::text, settings_id::text, NULL, user_filter_config FROM entra_sync_settings
  UNION ALL SELECT 'Entra tenant filter', tenant::text, managed_tenant_id::text, NULL, filter_config FROM entra_managed_tenant_user_filters
  UNION ALL SELECT 'Workflow draft', to_jsonb(w)->>'tenant', workflow_id::text, name::text, draft_definition FROM workflow_definitions w
  UNION ALL SELECT 'Workflow version', NULL, workflow_id::text || ' v' || version, NULL, definition_json FROM workflow_definition_versions
  UNION ALL SELECT 'Service request form', tenant::text, definition_id::text, name::text, form_schema FROM service_request_definitions
  UNION ALL SELECT 'Workflow run redaction', tenant::text, NULL, NULL, settings->'workflowRunStudio' FROM tenant_settings
)
SELECT area, tenant, id, name, value #>> '{}' AS pattern
FROM source, LATERAL jsonb_path_query(doc, 'strict $.**') AS value
WHERE jsonb_typeof(value) = 'string'
  AND value #>> '{}' ~ '\(\?(=|!|<=|<!)|\\[1-9]|\\k<'
GROUP BY 1, 2, 3, 4, 5
ORDER BY 1, 2, 3;
```

The search has two limits:

- It cannot find patterns that are only too long or too complex.
- It has not been run on Citus.

## While Redis is down

These entry points turn traffic away until Redis returns:

- Inbound webhooks, including Microsoft mail notifications
- SCIM user provisioning
- New MCP app connections (OAuth client lookups)
- New MCP event subscriptions

The API, outgoing mail and outgoing webhooks keep working without a quota.

Microsoft retries refused mail notifications for a limited time. A job that runs every 15 minutes also
collects missed Microsoft mail. Other providers' webhooks depend on that provider retrying.
