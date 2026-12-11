# Implementation Plan: Contact View Edit Presentation & Header Controls Alignment

- **Card:** `a79ba8da-f789-49e7-a761-2127ca35f549` ("Contact view: align edit functionality presentation and header controls with client view")
- **PSA Ticket:** `alga-2026-0003582`
- **Companion Work:** Card `fc267caa-23aa-4d82-a0c1-1223e401288f` / PR `#4707` (PSA `alga-2026-0003577`, currently `OPEN` — not yet merged into this branch)
- **Branch:** `codex/seattle-a79ba8da-f789-49e7-a761-2127ca35f549`
- **Edition Scope:** Community Edition core (`packages/clients`, `packages/ui`, `server/src/app/msp/contacts/[id]`, `server/public/locales`). No Pro/EE boundary impact.

---

## 1. Goal

Give MSP users viewing a contact (`/msp/contacts/[id]`, `ContactQuickView` drawers, and legacy ticket/interaction `ContactDetailsView` headers) the same clear, discoverable edit presentation, header/toolbar hierarchy, and fail-closed RBAC gating established on the Client view in PR `#4707`:

1. Contact editing (`Edit contact`) is immediately discoverable as a primary header CTA (`variant="default" size="sm"`) alongside the contact name, with secondary actions (`Submit service request`, `Back to Contacts`) styled as clean `variant="ghost" size="sm"` controls.
2. Avatar editing (`ContactAvatarUpload` / `EntityImageUpload` with localized `"Change avatar"` label) is surfaced directly in the hero header, separated from the contact name block by a theme-aware vertical divider, and cleanly separated from contact-details editing.
3. Saving contact details, inline fields (role, notes), or the contact avatar updates the header and overview tiles immediately without a page reload.
4. All contact-mutating affordances fail closed on `contact:update` permission across full-page, quick-view drawer, and `ContactDetailsView` surfaces.

---

## 2. Settled Design Decisions (XO Design Desk)

These decisions are final for this card:

1. **Surface `ContactAvatarUpload` in the hero header; remove the duplicate from `ContactDetailsEdit`:**
   - Render compact `ContactAvatarUpload` (`size="md"`, `canModify={canUpdateContact}`, localized `"Change avatar"` overlay button) in `ContactBentoLayout`'s hero header to the left of the contact name block, separated by a vertical divider (`h-8 w-px shrink-0 bg-[rgb(var(--color-border-200))]`), mirroring `ClientDetails.tsx` from PR `#4707`.
   - Remove the duplicate `ContactAvatarUpload` (plus its local `avatarUrl` state and redundant `getContactAvatarUrlActionAsync` effect) from `ContactDetailsEdit.tsx`. Keeping it inside the drawer does **not** cost nothing: it puts a second avatar upload control directly above the Full Name input (reintroducing ambiguity), adds a redundant avatar fetch on every drawer open, and creates state desync because `ContactDetailsEdit` does not propagate avatar changes back to `ContactBentoLayout` and `updateContact()` does not return `avatarUrl`.
2. **Scope `ContactDetailsView` strictly to `contact:update` gating and button hierarchy:**
   - `ContactDetailsView.tsx` (mounted in ticket and interaction drawers via `MspTicketsPageClient.tsx`, `MspTicketDetailsContainerClient.tsx`, and `InteractionDetails.tsx`) receives fail-closed `contact:update` gating on its header `Edit` button and inline client-edit pencil button, plus header button hierarchy alignment (`Edit` -> `variant="default" size="sm"` with `Pencil`, `Back` -> `variant="ghost" size="sm"`, `Go to contact` -> `variant="soft" size="sm"`).
   - No drawer layout redesign and no avatar upload inside `ContactDetailsView`.
3. **Preserve `Edit contact` label and `quickView` editability in `ContactBentoLayout`:**
   - Keep `t('contactBento.editContact', { defaultValue: 'Edit contact' })` (already translated in all 11 shipped locales, unambiguous against `"Change avatar"`, and keeps `#contact-bento-edit-contact` and existing test selectors stable).
   - Unlike `ClientDetails` (where `quickView` is a read-only summary), `ContactQuickView` (`ContactBentoLayout` with `quickView={true}`) actively supports editing contacts from the Client Contacts tab and propagating `onChangesSaved`. Keep the header `Edit contact` button and `ContactAvatarUpload` active in `quickView` when `canUpdateContact === true`.

---

## 3. Companion Pattern Reference (PR `#4707` — Not Yet on Branch)

PR `#4707` is currently `OPEN` and its commits are not on `codex/seattle-a79ba8da-f789-49e7-a761-2127ca35f549`. The finalized Client view header pattern to mirror is:

- **Two-tier header structure:**
  - **Tier 1 (navigation strip, `data-print-hide`, shown when `!quickView`):** `<div className="-ml-2 shrink-0">` wrapping `<BackNav href="/msp/contacts" variant="ghost" size="sm">` with `<ArrowLeft className="h-4 w-4 shrink-0" aria-hidden="true" />` and `inline-flex items-center gap-1.5`.
  - **Tier 2 (identity + toolbar row):** `flex flex-wrap items-center justify-between gap-x-4 gap-y-3`:
    - **Left identity cluster (`min-w-[min(100%,18rem)] flex-1`):** `ContactAvatarUpload` (`size="md"`, `shrink-0`) -> vertical divider (`<div aria-hidden="true" className="h-8 w-px shrink-0 bg-[rgb(var(--color-border-200))]" />`) -> name/metadata block (`min-w-0 flex-1`) whose top line pairs truncating `<h1 title={contact.full_name}>` with primary RBAC-gated `<Button id={`${id}-edit-contact`} variant="default" size="sm" className="shrink-0 whitespace-nowrap gap-1.5" data-print-hide>` (`<Pencil className="h-4 w-4 shrink-0" aria-hidden="true" />`) and status/mailbox/portal chips.
    - **Right action & metadata cluster:** action toolbar (`data-contact-header-actions`, `data-print-hide`, `flex flex-wrap items-center gap-2`) holding `Submit service request` as `<Button id={`${id}-submit-service-request`} variant="ghost" size="sm" asChild className="gap-1.5 whitespace-nowrap">` with `<ClipboardPlus className="h-4 w-4 shrink-0" aria-hidden="true" />`, with the subtle `Contact since` / `Last touch` metadata stack positioned cleanly below the toolbar baseline (matching `entraSyncStatus` below `data-client-header-actions`).
- **RBAC hook pattern:** `useClientUpdatePermission.ts` probes `checkCurrentUserPermission('client', 'update')` from `@alga-psa/auth/actions` and fails closed (`false`) while loading or on error.
- **`EntityImageUpload` accessibility & theme token:** replaces hardcoded `aria-label={`Edit ${entityType} image`}` and `text-gray-700` with localized `profile.imageUpload.changeLogo` / `profile.imageUpload.changeAvatar` for both `aria-label` and `title`, stable `id={`edit-${entityType}-image-button`}`, and `text-[rgb(var(--color-text-700))]`.

---

## 4. Permission Plumbing (`contact:update`, Fail-Closed)

Server-side actions already enforce `contact:update`:
- `updateContact` (`packages/clients/src/actions/contact-actions/contactActions.tsx:815`) calls `assertMspPermission(user, 'contact', 'update', ...)`.
- `uploadContactAvatar` / `deleteContactAvatar` (`packages/clients/src/actions/contactAvatarActions.ts:26,80`) delegate to `canManageContactAvatar` (`packages/user-composition/src/lib/contactAvatarAuthorization.ts:14-16`), which enforces `hasPermission(currentUser, 'contact', 'update', knex)` for `internal` users.

### Client + SSR Gating Mechanism

1. **New hook `packages/clients/src/components/contacts/useContactUpdatePermission.ts`:**
   - Mirrors `useClientUpdatePermission.ts`, calling `checkCurrentUserPermission('contact', 'update')` from `@alga-psa/auth/actions`.
   - Signature: `useContactUpdatePermission(providedPermission?: boolean | PromiseLike<boolean>): { canUpdate: boolean; loading: boolean }`.
   - When `typeof providedPermission === 'boolean'`, returns `{ canUpdate: providedPermission, loading: false }` immediately with no extra client RPC (used when SSR page already resolved the permission).
   - Otherwise initializes `canUpdate = false`, `loading = true`, resolves `allowed === true`, and fails closed to `false` on any error/rejection or unmount.
2. **SSR preload in `server/src/app/msp/contacts/[id]/page.tsx`:**
   - Add `settledValue(checkCurrentUserPermission('contact', 'update'), false)` to the existing `Promise.all` (alongside `getContactPortalPermissions()`) and pass `canUpdateContact` to `<ContactBentoLayout>`. This eliminates initial-load flicker for authorized users on `/msp/contacts/[id]` while still failing closed on error.
3. **Drawer / embedded callers (`ContactQuickView`, `useContactQuickViewDrawer`, `ContactDetailsView`):**
   - Omit `canUpdateContact` by default so `useContactUpdatePermission()` probes `contact:update` fail-closed on mount without requiring every drawer host (`MspTicketsPageClient`, `MspTicketDetailsContainerClient`, `InteractionDetails`, `ClientContactsList`, `ClientCommandCenter`) to thread permission props.

### Exhaustive Surface Gating Matrix

| Surface / Control | File & Location | Gated on `contact:update`? | Behavior when unauthorized (`canUpdateContact === false`) |
| --- | --- | --- | --- |
| Hero avatar upload overlay | `ContactBentoLayout.tsx` (`ContactAvatarUpload`) | Yes (`canModify={canUpdateContact}`) | Renders read-only avatar with no edit pencil or upload/delete controls |
| Hero `Edit contact` button (`#${id}-edit-contact`) | `ContactBentoLayout.tsx` | Yes | Not rendered; `openEditDrawer` also early-returns defensively |
| Page shortcut `c` (`usePageCreateShortcut`) | `ContactBentoLayout.tsx:452` | Yes (`{ enabled: canUpdateContact }`) | Shortcut disabled; pressing `c` does not open `ContactDetailsEdit` |
| Inline role edit (`#${id}-role-edit` / `#${id}-role-input`) | `ContactBentoLayout.tsx:488-516` | Yes | Renders plain non-interactive `<span>` when `contact.role` is set; renders nothing when empty (no `"Add role"` CTA); `commitRole`/`saveField` guard defensively |
| Reach tile `+` (`#${id}-reach-add`) & empty actions (`#${id}-email-add`, `#${id}-phone-add`) | `ContactBentoLayout.tsx:584,607,631` | Yes | Action buttons omitted; read-only email/phone rows and empty labels remain |
| Locations tile `+` (`#${id}-locations-add`) & empty action (`#${id}-locations-add-first`) | `ContactBentoLayout.tsx:874,912` | Yes | Action buttons omitted; work arrangement badge, locations list, and empty/remote text remain |
| Notes tile `Edit` (`#${id}-notes-edit`), inline editor, & `Add notes` (`#${id}-notes-add`) | `ContactBentoLayout.tsx:926-993` | Yes | Edit/Add buttons and textarea editor hidden; read-only note text, empty label, and `notes_document_id` link remain |
| `ContactDetailsView` header `Edit` button (`#${id}-edit-button`) | `ContactDetailsView.tsx:425-436` | Yes (`!isInDrawer && canUpdateContact`) | Not rendered; `handleEditContact` guards defensively |
| `ContactDetailsView` inline client edit (`#edit-client-btn`) | `ContactDetailsView.tsx:525-535` | Yes (`!clientReadOnly && canUpdateContact`) | Not rendered; `handleClientChange` guards defensively |
| `TagManager`, `portalTile`, `Submit service request`, Tickets, Interactions, Documents, Credentials, Assets | `ContactBentoLayout.tsx` | No (separate domains) | Unchanged; each governs itself via its own permission / prop gate |

---

## 5. File-by-File Changes

### 5.1 `packages/clients/src/components/contacts/useContactUpdatePermission.ts` (New)
- Export `useContactUpdatePermission(providedPermission?: boolean | PromiseLike<boolean>)` calling `checkCurrentUserPermission('contact', 'update')` from `@alga-psa/auth/actions`.
- Strictly fail closed (`false`) during loading and on rejection/exception; handle unmount cancellation cleanly; short-circuit when `typeof providedPermission === 'boolean'`.

### 5.2 `packages/clients/src/components/contacts/ContactAvatarUpload.tsx` (Modify)
- Extend `ContactAvatarUploadProps` with optional:
  - `canModify?: boolean` (default `true` to preserve backwards compatibility for any other callers, while `ContactBentoLayout` explicitly passes `canModify={canUpdateContact}`)
  - `size?: 'sm' | 'md' | 'lg' | 'xl'` (default `'md'`)
  - `className?: string`
- Forward `canModify`, `size`, and `className` to `<EntityImageUpload />`.

### 5.3 `packages/clients/src/components/contacts/bento/ContactBentoLayout.tsx` (Modify)
- **Props:** add optional `canUpdateContact?: boolean`. Resolve `const { canUpdate: canUpdateContact } = useContactUpdatePermission(canUpdateContactProp);`.
- **Imports:** add `ArrowLeft`, `ClipboardPlus` from `lucide-react`; replace unused `ContactAvatar` with `ContactAvatarUpload` from `'../ContactAvatarUpload'`; import `useContactUpdatePermission` from `'../useContactUpdatePermission'`.
- **Two-tier hero header inside `<BentoTile id={`${id}-hero`} className="col-span-12">`:**
  - Wrap hero contents in `<div className={`flex flex-col gap-2.5 ${quickView ? 'pr-8' : ''}`}>` (`pr-8` prevents `Drawer.tsx`'s `absolute top-4 right-4` close button from overlapping hero content in `ContactQuickView`).
  - **Tier 1 (`!quickView`):** top navigation strip (`data-print-hide`) with `<div className="-ml-2 shrink-0">` and `<BackNav href="/msp/contacts" variant="ghost" size="sm">` containing `<ArrowLeft className="h-4 w-4 shrink-0" aria-hidden="true" />` + `t('contactDetails.backToContacts', { defaultValue: 'Back to Contacts' })`.
  - **Tier 2 (`flex flex-wrap items-start justify-between gap-x-4 gap-y-3`):**
    - **Left identity cluster (`flex items-start gap-3 min-w-[min(100%,18rem)] flex-1`):**
      - `<ContactAvatarUpload contactId={contact.contact_name_id} contactName={contact.full_name} currentAvatarUrl={contact.avatarUrl || null} canModify={canUpdateContact} size="md" onAvatarUpdated={handleAvatarUpdated} />`
      - Vertical divider: `<div aria-hidden="true" className="mt-1 h-8 w-px shrink-0 bg-[rgb(var(--color-border-200))]" />`
      - Name + chips + metadata + tags column (`min-w-0 flex-1`):
        - Top row (`flex flex-wrap items-center gap-2`): truncating `<h1 title={contact.full_name} className="min-w-0 truncate text-lg font-bold text-[rgb(var(--color-text-900))]">{contact.full_name}</h1>`, RBAC-gated primary CTA:
          ```tsx
          {canUpdateContact ? (
            <Button
              id={`${id}-edit-contact`}
              type="button"
              size="sm"
              variant="default"
              onClick={openEditDrawer}
              className="shrink-0 whitespace-nowrap gap-1.5"
              data-print-hide
            >
              <Pencil className="h-4 w-4 shrink-0" aria-hidden="true" />
              {t('contactBento.editContact', { defaultValue: 'Edit contact' })}
            </Button>
          ) : null}
          ```
          followed by existing `shared_mailbox` badge, Active/Inactive chip, and `portalChip`.
        - Second row: inline role edit (gated on `canUpdateContact` per Section 4), client link, primary email, primary phone `CallLink`.
        - Third row: `TagManager` (unchanged).
    - **Right toolbar & metadata cluster (`flex shrink-0 flex-col items-start lg:items-end gap-1 max-w-full`):**
      - Action toolbar (`data-contact-header-actions`, `data-print-hide`, rendered when `submitServiceRequestHref` is present):
        ```tsx
        <div className="flex flex-wrap items-center gap-2" data-contact-header-actions data-print-hide>
          <Button
            id={`${id}-submit-service-request`}
            size="sm"
            variant="ghost"
            asChild
            className="gap-1.5 whitespace-nowrap"
          >
            <Link href={submitServiceRequestHref}>
              <ClipboardPlus className="h-4 w-4 shrink-0" aria-hidden="true" />
              {t('contactBento.submitServiceRequest', { defaultValue: 'Submit service request' })}
            </Link>
          </Button>
        </div>
        ```
      - Metadata (`Contact since {{date}}` and `Last touch ...`) beneath the toolbar baseline in `text-xs text-[rgb(var(--color-text-500))]`.
- **State consistency without page reload (Acceptance Criterion #3):**
  - `updateContact` (`contactActions.tsx:929`) returns `{ ...updated, locations, removedLocationCount }` **without `avatarUrl`**. Update both `saveField` (line 405) and `openEditDrawer`'s `onSave` (line 433) to preserve the current avatar URL:
    ```ts
    setContact((previous) => ({
      ...updated,
      avatarUrl: updated.avatarUrl ?? previous.avatarUrl ?? null,
    }));
    ```
  - For `handleAvatarUpdated(newAvatarUrl: string | null)`: note that `EntityImageUpload.tsx:283-295` calls `onImageChange(null)` synchronously on upload success followed 50ms later by `onImageChange(timestampedUrl)`. Update local `contact.avatarUrl` immediately so the preview stays synchronized, and guard parent refresh callbacks (`onChangesSaved?.()`, `void onContactUpdated?.()`) so a transient `null` during upload does not trigger duplicate refreshes (e.g., debounce or call parent callbacks on non-null upload URL and confirmed delete, or track previous URL cleanly).
- **Permission gating:** apply all `canUpdateContact` gates listed in Section 4 (`usePageCreateShortcut`, `openEditDrawer`, `saveField`, inline role, Reach tile, Locations tile, Notes tile).

### 5.4 `packages/clients/src/components/contacts/bento/ContactQuickView.tsx` (Modify)
- Add optional `canUpdateContact?: boolean` to `ContactQuickViewProps` (already spread into `<ContactBentoLayout {...props} quickView />`).

### 5.5 `server/src/app/msp/contacts/[id]/page.tsx` (Modify)
- Import `checkCurrentUserPermission` from `@alga-psa/auth/actions`.
- Add `settledValue(checkCurrentUserPermission('contact', 'update'), false)` to the `Promise.all` fetch tuple as `canUpdateContact`.
- Pass `canUpdateContact={canUpdateContact}` to `<ContactBentoLayout />`.

### 5.6 `packages/clients/src/components/contacts/ContactDetailsEdit.tsx` (Modify)
- Remove the duplicate `<ContactAvatarUpload />` block (lines 401–409), its import, the `avatarUrl` local state (line 83), and the `getContactAvatarUrlActionAsync` fetch inside `fetchData` (lines 148–151 and unused import on line 26).
- Keep all other form fields, validation, tag management, shortcuts, and `DrawerFooter` buttons intact.

### 5.7 `packages/clients/src/components/contacts/ContactDetailsView.tsx` (Modify — Scoped per Decision 2)
- Add optional `canUpdateContact?: boolean` to `ContactDetailsViewProps`.
- Resolve `const { canUpdate: canUpdateContact } = useContactUpdatePermission(canUpdateContactProp);`.
- Guard `handleEditContact` and `handleClientChange` on `canUpdateContact`.
- Header controls (lines 400–437):
  - `Back` button: `variant="ghost" size="sm" className="gap-1.5 whitespace-nowrap"` with `<ArrowLeft className="h-4 w-4 shrink-0" aria-hidden="true" />`.
  - `Go to contact` button (`isInDrawer`): `variant="soft" size="sm" className="gap-1.5 whitespace-nowrap"` with `<ExternalLink className="h-4 w-4 shrink-0" aria-hidden="true" />`.
  - `Edit` button: gate on `!isInDrawer && canUpdateContact`, upgrade from `variant="soft"` to `variant="default" size="sm" className="gap-1.5 whitespace-nowrap"` with `<Pencil className="h-4 w-4 shrink-0" aria-hidden="true" />` (replacing `Pen`), matching the primary edit button hierarchy.
- Inline client edit button (`#edit-client-btn`, line 525): gate on `!clientReadOnly && canUpdateContact`.
- Do not modify the rest of the drawer layout or add avatar upload here.

### 5.8 `packages/clients/src/actions/contactAvatarActions.ts` (Modify — Small Cache Hygiene)
- Add `revalidatePath(\`/msp/contacts/${contactId}\`)` alongside the existing `revalidatePath(\`/contacts/${contactId}\`)` in both `uploadContactAvatar` and `deleteContactAvatar` so Next.js route cache stays consistent on navigation after an avatar change.

### 5.9 Conditional Sync with PR `#4707` (Only If PR `#4707` Has Not Yet Merged Into Base Branch)
Before editing these files, verify whether PR `#4707` has already landed on the branch:
- **`packages/ui/src/components/EntityImageUpload.tsx`:**
  - Compute `editImageLabel`: `entityType === 'client' || entityType === 'tenant' ? t('profile.imageUpload.changeLogo', 'Change logo') : t('profile.imageUpload.changeAvatar', 'Change avatar')`.
  - On the pencil overlay `<button>` (lines 524–533): add `id={`edit-${entityType}-image-button`}`, set `aria-label={editImageLabel}` and `title={editImageLabel}`, and replace `text-gray-700` with `text-[rgb(var(--color-text-700))]`.
- **`server/src/test/unit/app/themeContract.paletteBaseline.ts`:**
  - If `EntityImageUpload.tsx` is updated above, lower `['packages/ui/src/components/EntityImageUpload.tsx', 2]` to `1`.
  - Ensure `ContactBentoLayout.tsx` (`12`), `ContactDetailsView.tsx` (`14`), and `ContactDetailsEdit.tsx` (`3`) introduce **zero** new hardcoded Tailwind palette classes; if any existing raw classes are removed, update their baseline numbers in lockstep.
- **`server/public/locales/*/client-portal.json`:** add `profile.imageUpload.changeLogo` and `profile.imageUpload.changeAvatar` across all 11 shipped locales (exact values in Section 6).

---

## 6. Localization Plan (All 11 Shipped Locales)

All shipped locale directories under `server/public/locales/`:
`de`, `en`, `es`, `fr`, `it`, `nl`, `pl`, `pt`, `sv`, `xx`, `yy`.

1. **`msp/contacts.json` (already complete — no new keys required):**
   - Verified present in all 11 locales:
     - `contactBento.editContact` (`"Edit contact"`)
     - `contactBento.submitServiceRequest` (`"Submit service request"`)
     - `contactDetails.backToContacts` (`"Back to Contacts"`)
     - `contactDetailsView.actions.goToContact` (`"Go to contact"`)
     - `common.actions.edit` / `common.actions.back`
2. **`client-portal.json` (`profile.imageUpload.changeLogo` and `profile.imageUpload.changeAvatar`):**
   - Not yet present on this branch because PR `#4707` is still open. Add the exact translations from PR `#4707` across all 11 locales (if not already present when implementing) so either merge order is conflict-free:

| Locale | `profile.imageUpload.changeLogo` | `profile.imageUpload.changeAvatar` |
| --- | --- | --- |
| `de` | `Logo ändern` | `Avatar ändern` |
| `en` | `Change logo` | `Change avatar` |
| `es` | `Cambiar logotipo` | `Cambiar avatar` |
| `fr` | `Modifier le logo` | `Modifier l’avatar` |
| `it` | `Cambia logo` | `Cambia avatar` |
| `nl` | `Logo wijzigen` | `Avatar wijzigen` |
| `pl` | `Zmień logo` | `Zmień awatar` |
| `pt` | `Alterar logotipo` | `Alterar avatar` |
| `sv` | `Byt logotyp` | `Byt profilbild` |
| `xx` | `⟦Ƈħȧƞɠḗ ŀȯɠȯ⟧` | `⟦Ƈħȧƞɠḗ ȧṽȧŧȧř⟧` |
| `yy` | `〖Ƈħȧƞɠḗ ŀȯɠȯ ·····〗` | `〖Ƈħȧƞɠḗ ȧṽȧŧȧř ······〗` |

---

## 7. Test Plan

### 7.1 New Unit & Component Tests

1. **`packages/clients/src/components/contacts/useContactUpdatePermission.test.ts`**
   - Starts fail-closed (`{ canUpdate: false, loading: true }`) before `checkCurrentUserPermission('contact', 'update')` resolves.
   - Resolves `{ canUpdate: true, loading: false }` when granted and `{ canUpdate: false, loading: false }` when denied.
   - Fails closed (`canUpdate: false`) when the permission probe throws/rejects.
   - Short-circuits immediately without invoking `checkCurrentUserPermission` when an explicit boolean (`true` or `false`) is passed.
   - Ignores late resolution after unmount.

2. **`packages/clients/src/components/contacts/bento/ContactBentoLayout.editPresentation.test.tsx`**
   - **Edit discovery & header/toolbar hierarchy (authorized, full-page & `quickView`):**
     - Full-page renders `BackNav` (`variant="ghost"` / `size="sm"`), `ContactAvatarUpload` (`canModify={true}`, `size="md"`), a vertical divider separating avatar and contact name, truncating `<h1>` with `title={contact.full_name}`, primary `Edit contact` button (`#${id}-edit-contact`, `variant="default"`, `size="sm"`), and `Submit service request` (`variant="ghost"`, `size="sm"`).
     - `quickView` omits `BackNav`, keeps `ContactAvatarUpload` + divider + `Edit contact`, and applies drawer close-button clearance (`pr-8`).
   - **Avatar vs. details separation & live updates without reload:**
     - Saving an updated `full_name` via `ContactDetailsEdit` updates the hero `<h1>` and **preserves `contact.avatarUrl`** even when `updateContact` returns an object without `avatarUrl`.
     - Saving an inline `role` or `notes` edit also preserves `contact.avatarUrl`.
     - Invoking `ContactAvatarUpload`'s `onAvatarUpdated` updates the hero avatar URL in-place without page reload and notifies parent callbacks cleanly.
   - **Fail-closed permission gating (`canUpdateContact = false` and pending probe):**
     - Hides `#${id}-edit-contact`.
     - Passes `canModify={false}` to `ContactAvatarUpload`.
     - Passes `{ enabled: false }` to `usePageCreateShortcut`.
     - Renders `contact.role` as non-interactive text when present and omits `"Add role"` when absent.
     - Hides Reach tile `+` (`#${id}-reach-add`) and empty-state add buttons (`#${id}-email-add`, `#${id}-phone-add`).
     - Hides Locations tile `+` (`#${id}-locations-add`) and empty-state add button (`#${id}-locations-add-first`).
     - Hides Notes tile `Edit` (`#${id}-notes-edit`) and `Add notes` (`#${id}-notes-add`) while keeping read-only notes text and `notes_document_id` link visible.

3. **`packages/clients/src/components/contacts/ContactDetailsView.permissions.test.tsx`**
   - When `contact:update` is granted: renders header `Edit` button (`variant="default" size="sm"`) when `!isInDrawer`, renders `#edit-client-btn` when `!clientReadOnly`, and keeps `Back` (`variant="ghost"`) and `Go to contact` (`variant="soft"`).
   - When `contact:update` is denied or probe fails: hides header `Edit` button and hides `#edit-client-btn` (fail-closed).

4. **`packages/clients/src/components/contacts/ContactAvatarUpload.test.tsx`**
   - Verifies `canModify`, `size`, and `className` pass through to `EntityImageUpload`.

5. **`packages/ui/src/components/EntityImageUpload.test.tsx`** (conditional if PR `#4707` not yet merged)
   - Asserts localized `"Change avatar"` (`entityType="contact"`) and `"Change logo"` (`entityType="client"`) on `aria-label` and `title`, plus `id="edit-contact-image-button"`.

### 7.2 Existing Unit Tests Requiring Updates

- `packages/clients/src/components/contacts/bento/ContactBentoLayout.fullEditSave.test.tsx`: mock `@alga-psa/auth/actions` (`checkCurrentUserPermission: vi.fn().mockResolvedValue(true)`) or pass `canUpdateContact` for edit-drawer tests (lines 96, 168), and mock `../ContactAvatarUpload`.
- `packages/clients/src/components/contacts/bento/ContactBentoLayout.locations.test.tsx`: mock `@alga-psa/auth/actions` and `../ContactAvatarUpload`, and pass `canUpdateContact` for `T032`'s `#contact-bento-locations-add-first` assertion (line 102).
- `packages/clients/src/components/contacts/bento/ContactBentoLayout.portalRole.test.tsx`: mock `@alga-psa/auth/actions` and `../ContactAvatarUpload`.
- `packages/clients/src/components/contacts/ContactDetailsEdit.clientChange.test.tsx`: remove obsolete `vi.mock('./ContactAvatarUpload', ...)` once `ContactAvatarUpload` is removed from `ContactDetailsEdit.tsx`.

### 7.3 Verification Commands (Implementation Phase)

- Vitest on all new and updated contact & `EntityImageUpload` unit tests.
- `themeContract.test.ts` (palette baseline check).
- Locale completeness/parity test suite across all 11 locale directories.
- Live browser verification in both light and dark themes on `/msp/contacts/[id]`, `ContactQuickView` drawer (from Client -> Contacts tab), and `ContactDetailsView` drawer (from Ticket / Interaction) with both an authorized MSP user (`contact:update`) and a read-only user lacking `contact:update`.

---

## 8. Explicit Out-of-Scope

- Redesigning `ContactDetailsView` drawer layout, table structure, or adding avatar upload inside `ContactDetailsView`.
- Modifying Client view components (`ClientDetails.tsx`, `ClientQuickView.tsx`, `PulseCards.tsx`).
- Merging or rebasing `main` / PR `#4707` into this branch during design planning.
- Redesigning `ContactDetailsEdit` form layout, field list, or validation beyond removing the duplicate `ContactAvatarUpload`.
- Changing `packages/client-portal/src/components/contacts/ContactAvatarUpload.tsx` (client-portal self-service avatar upload).
- Changing server-side RBAC enforcement (`updateContact` and `canManageContactAvatar` already enforce `contact:update`).
- Changing non-`contact:update` permissions (portal access, tags, tickets, interactions, documents, credentials, assets, service requests).

---

## 9. Risks & Mitigations

1. **PR `#4707` merge-order conflict on `EntityImageUpload.tsx` and `client-portal.json`:**
   - *Risk:* PR `#4707` is still open; diverging keys, translations, or markup would create merge conflicts.
   - *Mitigation:* Check branch state before editing `EntityImageUpload.tsx` and `client-portal.json`; if PR `#4707` is not yet merged, apply its exact keys, translations (Section 6), and token fix verbatim so either merge order resolves cleanly.
2. **`updateContact()` drops `avatarUrl` from local state:**
   - *Risk:* `updateContact()` returns the DB row + `locations` without `avatarUrl`; calling `setContact(updated)` directly would make the hero avatar disappear after saving contact details, role, or notes.
   - *Mitigation:* Merge `avatarUrl: updated.avatarUrl ?? previous.avatarUrl ?? null` in both `saveField` and `openEditDrawer`'s `onSave`, and assert this in unit tests.
3. **`EntityImageUpload` two-phase `onImageChange(null)` -> `onImageChange(timestampedUrl)` callback:**
   - *Risk:* During upload, `EntityImageUpload` emits `null` before emitting the timestamped URL 50ms later; blindly invoking `onChangesSaved` / `onContactUpdated` on every call would cause double refreshes or flicker.
   - *Mitigation:* Handle transient `null` cleanly in `ContactBentoLayout`'s `handleAvatarUpdated` so parent refresh callbacks run once per settled avatar change.
4. **Existing `ContactBentoLayout` tests breaking under fail-closed gating:**
   - *Risk:* `ContactBentoLayout.fullEditSave.test.tsx` and `ContactBentoLayout.locations.test.tsx` render without `canUpdateContact` and do not mock `@alga-psa/auth/actions`.
   - *Mitigation:* Update those test files explicitly while adding dedicated fail-closed unauthorized test coverage.
5. **Narrow drawer / `quickView` wrapping and close-button overlap:**
   - *Risk:* Expanding `EntityImageUpload`'s inline upload/delete/cancel controls or rendering the hero inside `Drawer.tsx` (`absolute top-4 right-4` close button) could clip or overlap controls.
   - *Mitigation:* Use `flex-wrap`, `min-w-0`, `truncate` on the name block, and `pr-8` clearance in `quickView` mode; verify visually in both full-page and drawer modes across light and dark themes.
6. **Theme palette baseline regression:**
   - *Risk:* Introducing raw Tailwind color utilities breaks `themeContract.test.ts`; modifying `EntityImageUpload.tsx` without updating its baseline count also fails.
   - *Mitigation:* Use `rgb(var(--color-...))` tokens exclusively and verify `themeContract.test.ts` before committing implementation.
