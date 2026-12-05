# Hudu two-way sync — contacts (People assets) + knowledge base (articles)

Decisions record for the phase that turns the Hudu integration from pull-only
(companies / assets / passwords / article browsing) into a two-way sync for two
new entity types: **contacts** (Hudu *People* assets) and **KB documents**
(Hudu *articles*).

Everything below is settled; the implementation follows it literally. No DB
migration is needed: mappings use the shared CE table
`tenant_external_entity_mappings` (entity-type-scoped unique indexes), and
settings / sync fingerprints live in existing jsonb columns.

## 1. Direction model

`hudu_integrations.settings.contact_sync` and `.kb_sync` each carry a
`direction` of `pull` | `push` | `two_way`.

| Entity | Default direction | Why |
| --- | --- | --- |
| Contacts | `push` (AlgaPSA → Hudu) | Contacts are Entra-sourced in AlgaPSA for the tenants asking for this; Hudu should mirror, not author. |
| KB documents | `pull` (Hudu → AlgaPSA) | Hudu is the authoring surface for client documentation; AlgaPSA is where technicians read it next to the ticket. |

Both default to `enabled: false`. Nothing syncs until an admin opts in, exactly
like the existing asset auto-sync toggle.

`two_way` is **newest-wins**, compared on the record's `updated_at` against the
fingerprints stored on the mapping row (§4). When both sides advanced since the
last sync the configured `conflict_winner` (`alga` by default) decides, and the
losing change is recorded as a conflict on the mapping metadata plus a count in
the run summary. Conflicts are never silently dropped and never merged
field-by-field — a half-merged contact is worse than a loud conflict flag.

## 2. Entra-won rule (contacts)

A contact with an **active** `entra_contact_links` row is owned by the Entra
sync. For those contacts:

- `pull` / `two_way` **never write** contact fields from Hudu. The mapping row
  is still created/refreshed (so the deep link and the push direction work) and
  the skip is counted as `entraSkipped` in the summary.
- `push` is unaffected: Entra → AlgaPSA → Hudu is the intended chain.

This keeps one writer per field and avoids the Entra reconciler and the Hudu
pull fighting over `full_name`/`email` on every run.

## 3. People-layout designation

A Hudu asset layout is designated as a *contacts* layout through the existing
asset-layout map (`settings.asset_layout_type_map`) using a new sentinel
`contacts`, a sibling of the existing `excluded` sentinel:

```json
{ "7": "workstation", "21": "contacts", "18": "excluded" }
```

Consequences:

- `resolveAssetTypeForLayout` treats `contacts` like `excluded` — it never
  resolves to an asset type, even if a tenant happens to register a custom
  asset type with the slug `contacts`.
- The asset import paths (`importHuduAssetCore`,
  `importUnmatchedHuduAssetsCore`) skip contact-designated layouts with the
  typed code `layout_contacts`, so a People asset can never land in the asset
  table as a device.
- `contact_sync.layout_ids` is the *effective* list of layouts the contact sync
  reads; when it is empty the designated layouts from the layout map are used.
  Explicit ids win so an admin can narrow the sync without un-designating a
  layout.

## 4. Field map + fingerprints

`settings.contact_sync.field_map` maps an AlgaPSA contact field to a **Hudu
field label** (not a derived key):

```json
{ "email": "Email Address", "phone": "Cell Phone Number", "role": "Title" }
```

The label is the wire key on push as well. Hudu's `custom_fields=` setter
matches `label.tr('_',' ').downcase` against the layout's label, so sending the
verbatim label is the only form that survives punctuation
(`Office Phone number (DID)` has no key-shaped equivalent). `deriveAssetFieldKey`
is still used for *reading* values out of a Hudu payload, where label
normalization is what we want.

Suggestions come from `GET /asset_layouts/{id}` and are label-first,
type-second: `Email`/`E-mail`/`Mail` → `email`, `Cell`/`Mobile`/`Phone` →
`phone`, `Title`/`Role`/`Job` → `role`, `Note` → `notes`. A `Email`-typed or
`Phone`-typed field matches as a fallback when no label hits.

Mapping rows (`tenant_external_entity_mappings`) carry, in `metadata`:

- `hudu_name`, `hudu_email`, `url`, `stale` — display + lifecycle;
- `last_pull_hash`, `last_push_hash` — stable hashes of the last payload
  applied in each direction. **Echo suppression**: a write whose outgoing
  payload hash equals the stored fingerprint is skipped, so a push does not
  bounce back as a pull on the next run;
- `hudu_updated_at`, `alga_updated_at`, `last_synced_at` — the newest-wins
  comparison inputs;
- `conflict` / `conflict_at` — set when both sides advanced.

## 5. Conversion limits (KB articles ⇄ in-app documents)

HTML → BlockNote uses the shared `convertHtmlToBlockNote`
(`@blocknote/server-util` `tryParseHTMLToBlocks` with the existing
comment/`<style>`/`<script>` scrub). BlockNote → HTML is a deliberate,
conservative serializer in `articleContent.ts` rather than BlockNote's own
`blocksToFullHTML`, because the round trip has to survive Hudu's sanitizer and
stay readable in Hudu's editor.

Accepted limits, stated up front:

- **Inline Hudu-hosted images are kept as remote URLs on pull.** The image is
  not downloaded into AlgaPSA's file storage; the block keeps Hudu's absolute
  URL. A reader without Hudu access sees a broken image, which is the honest
  outcome — silently copying client documentation images into another store is
  not something to do implicitly.
- **Unexportable blocks are flattened on push.** Any block type without an HTML
  equivalent (and any block whose children can't be represented) degrades to a
  paragraph carrying its plain text. Nothing is dropped; structure is.
- Script/style/iframe/event-handler content is stripped in **both** directions.
- Tables round-trip as tables; checklists round-trip as `<ul>` with a leading
  `[x]`/`[ ]` marker (Hudu has no checklist element).

## 6. Scope of the KB sync

- `pull`: per mapped client, Hudu company articles → in-app documents, filed
  under a `Hudu KB` folder path and associated to the client via
  `document_associations`. Optionally the central (no-company) KB as
  tenant-level documents, behind `kb_sync.include_central`.
- `push`: documents that already carry a Hudu mapping, plus (when
  `push_unmapped` is on) documents in the designated folder for a mapped
  client. `company_id` comes from the document's client association; a document
  with no client association pushes to the central KB.
- Draft articles are pulled only when `include_drafts` is on; archived articles
  flag the mapping `stale` and never delete the AlgaPSA document.
- Hudu's 300 req/min budget is respected by the existing sequential + backoff
  behaviour of `HuduClient`; the sync never fans out in parallel.

## 7. Engine + job

`runHuduTenantSync` grows two optional phases after the existing asset phase,
each gated by its own `settings` block, and `HuduTenantSyncSummary` grows
per-phase counters (`contacts`, `kb`). The existing
`maintenance-fanout:hudu-auto-sync` Temporal schedule drives them — no new
schedule, no new job handler.

## 8. Verified live against a self-hosted Hudu

Checked on the local instance (`http://hudu.localtest.me`, Hudu's own
`asset_layouts`/`assets`/`articles` controllers read from the container) while
building this, because each one changes the code:

- **Asset create is company-scoped and `custom_fields` must be an ARRAY.**
  `POST /companies/{id}/assets` with `{ asset: { …, custom_fields: [ {label: value} ] } }`.
  A bare object is rejected with "custom_fields must be an array of objects
  (use [ ] not { })". Hence `toAssetWriteBody` wrapping the map in a
  one-element array, and omitting the key entirely when the map is empty so a
  plain rename cannot blank fields.
- **The wire key is the field LABEL, verbatim.** Hudu matches
  `label.tr('_',' ').downcase` against the layout label, so `Office Phone
  number (DID)` has no key-shaped equivalent — a derived snake_case key is
  silently dropped as an invalid field.
- **`GET /companies/{id}/assets` includes ARCHIVED assets** unless `archived`
  is passed. Both sync cores therefore test `archived === true` explicitly
  rather than assuming the list is live-only, and the archive-mirror branch
  checks the current flag before archiving again.
- **Article list payloads already carry `content`**, so the pull does not need
  a GET per article; `loadArticleBody` only falls back to
  `GET /articles/{id}` when a body is missing.
- Article writes are `{ article: { name, content, company_id?, folder_id?,
  enable_sharing? } }`; archive is `PUT /articles/{id}/archive`.

## 9. Not in scope

- No backfill of existing contacts into Hudu on enable; the first run does it,
  visibly, with a summary.
- No field-level direction overrides (a per-field "Hudu wins" matrix). One
  direction per entity type.
- No deletion in either direction, ever. Missing/archived ⇒ `stale`.
