# Billing Areas in Authorization Bundles

- Slug: `2026-12-31-billing-contract-area-bundle`
- Date: `2026-12-31`
- Status: Draft

## Summary

Technicians need to create and edit client contracts and contract lines. They also need to maintain the Pricing screens: service types, service categories, services and products. They must not get the rest of Billing, such as invoices, quotes, tax settings or payments. Today the only switch is the RBAC `billing` permission, and it opens all of Billing.

This plan adds a `billing_areas` constraint to authorization bundles. An administrator keeps `billing` in the technician role. A bundle rule on the `billing` resource then names the areas that permission still reaches:

- `contracts`: contract templates, client contracts and contract lines
- `pricing`: service types, service categories, services and products (everything in the Pricing group except Tax)

Each billing permission check that guards one of those areas names its area. When a user has a `billing_areas` rule, a check passes only if it names a permitted area. With no such rule, every check behaves exactly as it does today.

## Problem

- `billing` is all-or-nothing. Granting it to technicians so they can maintain contracts also lets them generate invoices, approve quotes, change tax settings and see payments.
- Bundles can narrow records by client, board or ownership, but nothing can narrow `billing` to sections of the Billing area.
- Per-product or per-service delineation inside contracts is not needed. Ryan: "requiring billing in general and then narrowing with bundle is the intended way".

## Goals

- Let an administrator limit a role's `billing` permission to the contracts area, the pricing area, or both, through the existing bundle editor.
- Keep the model "billing is required, a bundle narrows it". A bundle never grants `billing` to someone who lacks it.
- Change nothing for tenants and users with no `billing_areas` rule. This includes users who are in other bundles.
- Show narrowed users only the Billing dashboard tabs their areas cover, and explain a direct link to any other tab.

## Non-goals

- Per-product, per-service or per-contract narrowing inside the contracts area.
- Narrowing the REST API, invoices, quotes, tax writes, tax providers, payments, hour-block administration, price books, cost rates or marketplace pricing policies. These checks stay untagged, so narrowed users are denied them.
- Changing the MSP sidebar. Billing links outside the user's areas still appear and open the dashboard's access-denied notice.
- Granting the RBAC `service` permission. The Services, Products and Service types screens also check `service`, which technicians need in their role.
- API-key subjects. `hasPermission` evaluates users. API keys keep their existing bundle evaluation.

## Users and Primary Flows

### Administrator narrows technicians to contracts and pricing

1. In Settings → Security → Policies (EE), the administrator opens a bundle and adds a rule on the `billing` resource.
2. They choose the "limits billing to selected areas" constraint. Billing area checkboxes appear: Contracts and Pricing. At least one must be ticked before the rule can be saved.
3. They publish the bundle and assign it to the technician role, team or users, as with any bundle.

### Technician works in contracts and pricing

1. The technician's role grants `billing` (read/create/update, as needed) and `service`.
2. They open Billing. The dashboard shows only Client contracts, Contract templates, Contract lines, Service types, Service categories, Services and Products.
3. Saving a contract, a contract line or a service category goes through checks tagged `contracts` or `pricing`, and succeeds.
4. Invoices, quotes, tax settings and every other untagged billing check refuse with the existing permission-denied messages.
5. A bookmarked link to an out-of-area tab shows "Your billing access does not include this page."

### Everyone else

Users without a `billing_areas` rule see and do exactly what they do today, whether or not they belong to other bundles.

## UX / UI Notes

- Bundle editor (`PolicyManagement.tsx`): the `billing_areas` constraint is offered only for the `billing` resource. Selecting it shows one checkbox per area, with ids `authorization-bundle-rule-billing-area-billing-{area}`, and helper text. Saving with no area selected shows "Select at least one billing area before saving this rule."
- Rule summaries read "limits billing to selected areas".
- Billing dashboard: when narrowed, tabs outside the permitted areas are hidden. A direct URL to a hidden tab renders an Alert (`billing-area-access-denied`) instead of the tab. Payments, the Marketplace issue queue and tabs with their own `requiredPermission` keep their existing gates.
- All strings live in `msp/admin` (editor) and `msp/billing` (dashboard) for every locale, including the `xx`/`yy` pseudo-locales.

## Requirements

### Functional Requirements

1. `@alga-psa/authorization` defines a `billing_areas` bundle constraint with `BILLING_AREAS = ['contracts', 'pricing']`. Validation restricts it to the `billing` resource and requires at least one known area in `config.billingAreas`. Unknown areas are refused.
2. The bundle rule mapper exposes a rule's areas as `BundleNarrowingRule.billingAreas`. Row-level SQL narrowing treats `billing_areas` like a plain template rule, because it is enforced at permission checks, not per row.
3. `loadBillingAreaRulesForUser` loads the published `billing_areas` rules that reach a user through user, role or team assignments, tenant-scoped, in one round trip. Load failures propagate. A failed load is never read as "no fence".
4. The fence (`billingAreaFence.ts`):
   - No matching rule for the action: the RBAC result stands.
   - Matching rules: their areas intersect.
   - A check that names no area is denied.
   - A check naming several areas passes when any of them is permitted.
   - Action aliases apply (for example `delete` falls back to `update` rules). Fence rules are filtered before alias matching, so a non-fence rule cannot hide one.
5. `hasPermission(user, resource, action, knex?, options?)` accepts `options.billingAreas`, and `PermissionCheck` accepts `billingAreas` in all three RBAC copies: `packages/auth`, `server/src/lib/auth` and `packages/authorization`.
   - The fence runs only after RBAC grants `billing`, so it never widens access.
   - Rules are loaded once per granted billing check.
   - `checkMultiplePermissions` loads them once per batch.
6. Billing server actions tag their `billing` checks:
   - `contracts`: contract, contract line, preset, template price set, pricing schedule, prepaid block, bucket, discount, billing profile and cycle anchor, wizard, report, simulation, renewal queue and rate review checks, plus `invoiceTemplates.getInvoiceTemplates` and `previewRecurringRevisionInvoiceImpact` used by the contract screens.
   - `pricing`: category actions, service price rollouts, the pricing half of rate review, and `getTaxRates` (the services and products tax pickers).
   - `contracts` or `pricing`: the commercial catalog read (`COMMERCIAL_READ_PERMISSIONS`) and the shared category reads.
7. The bundle editor payload carries `billingAreas`, `constraintResourceTypes` and `availableBillingAreas`. The editor offers the constraint only for its resource types, and blocks saving a `billing_areas` rule with no area.
8. The Billing dashboard tags tabs with their area and uses `useBillingAreaAccess` (EE only). The hook asks `checkCurrentUserPermissions` for an untagged `billing:read` and one tagged read per area.
   - The user is narrowed when the untagged read is denied and at least one area is granted.
   - Errors fall back to "not narrowed". The server-side checks still enforce access.

### Non-functional Requirements

- No schema change and no migration. The constraint is stored in the existing `authorization_bundle_rules.constraint_key` and `config` columns.
- One extra tenant-scoped query per granted billing check, and one per `checkMultiplePermissions` batch. No query for checks on other resources, or for denied ones.
- All queries go through `tenantDb`.

## Security / Permissions

- Narrowing only. A user without RBAC `billing` gains nothing from a `billing_areas` rule.
- An untagged billing check is denied to a narrowed user. New billing features are therefore closed to narrowed users until someone tags them on purpose.
- Rule-load failures fail closed: the error propagates, and the check does not pass.
- Known read: `getTaxRates` is tagged `pricing`, so narrowed users can read tax rates. Tax writes and tax-provider settings stay denied.

## Rollout / Migration

No migration and no feature flag. Behaviour changes only for users who are assigned a published bundle with a `billing_areas` rule. The constraint is edited in the EE bundle editor. CE has no editor, so no CE tenant can create the rule.

## Open Questions

- Should narrowed users keep reading tax rates (`getTaxRates`), or should the service and product tax pickers degrade instead?
- Should the MSP sidebar hide Billing links outside the user's areas? The dashboard already hides the tabs and explains direct links.
- Should more areas follow, for example `invoices` or `quotes`? The constraint takes a list, so new areas are additive.

## Acceptance Criteria (Definition of Done)

- With no `billing_areas` rule, `hasPermission` and `checkMultiplePermissions` return what plain RBAC returns, for tagged and untagged checks. This is proven by unit tests in `packages/auth` and `packages/authorization`.
- With a `contracts` rule, contract checks pass while untagged billing checks and `pricing`-only checks are denied. With both areas, both kinds pass.
- No rule lookup happens for users that RBAC denies `billing`.
- The dashboard hides out-of-area tabs only for narrowed EE users, and shows the access-denied notice on direct links.
- The `authorization`, `auth` and `billing` packages typecheck, and the touched `ee/server` files typecheck. Translation validation passes, and the targeted unit tests pass.
