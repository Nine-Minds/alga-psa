# Hudu two-way sync — contacts (People assets) + knowledge base (articles)

Decisions record for the phase that turns the Hudu integration from pull-only
(companies / assets / passwords / article browsing) into a two-way sync for two
new entity types: **contacts** (Hudu *People* assets) and **KB documents**
(Hudu *articles*).

Everything below is settled; the implementation follows it literally. No DB
migration is needed: mappings use the shared CE table
`tenant_external_entity_mappings` (entity-type-scoped unique indexes), and
settings / sync fingerprints live in existing jsonb columns.

Revised 2026-12-05 after review: §2a (no silent fuzzy links), §3 (sentinel
shape), §4 (symmetric fingerprints, phone merge, no resurrection), §6 (realm
scope on the KB push), §7 (search index). Those six are corrections to
behaviour that could damage records, not new scope.

Revised 2026-12-10: §1 (a two-way conflict is PARKED for an operator — the
`conflict_winner` auto-pick setting is gone), §1a (an AlgaPSA edit must reach
Hudu), §3 (the contact sync's explicit layout picks are what the asset import
honours, not the designation alone), §8a (the mapping tables are paged).

Revised 2026-12-11 after the operator's hands-on round. Authority, verbatim:
"OPERATOR DECISION, scope expansion approved by the user after testing this
card by hand. Two work items, both in PR #4735. Merge origin/main into the
branch first." The two items are §0 (reconnecting Hudu must not erase the sync
settings — reproduced live) and, as the second, §10 (a KB article may be
restricted to particular clients — a general KB feature) with §11 (a pulled
Hudu article becomes a real KB article, not a bare document in a locked
folder). §6 is superseded by §11 for new imports.

That approved expansion is also why this phase has a DB migration at all — the
"no migration is needed" line above described the contact/KB sync itself, which
still needs none. `20261211120000_add_kb_article_client_scope` belongs to §10:
additive only (one defaulted column plus one join table), reversible, no
backfill, and every existing article keeps `client_scope = 'all'`.

## 0. Reconnecting Hudu keeps the tenant's sync configuration

`connectHudu` handed `settings: { password_access }` to
`upsertHuduIntegration`, which **replaces** the jsonb column. Connecting with a
rotated API key therefore wiped `contact_sync`, `kb_sync`,
`asset_layout_type_map`, `autoSync` and `last_sync` — reproduced live: both
syncs went back to disabled and the directions and field map were gone. The
configuration is the tenant's, not the key's.

- `connectHuduIntegration` (the repository) writes the connection columns and
  **merges** `password_access` into the settings jsonb in ONE statement
  (`coalesce(settings,'{}') || jsonb_build_object(...)` inside the upsert's
  `ON CONFLICT DO UPDATE`). Not a read-then-write: two concurrent connects
  would lose one of them.
- A **rotated key on the same base URL** — and a disconnect followed by a
  connect on the same base URL, since disconnect only clears the secrets and
  the `is_active` flag — keeps every settings key.
- A base URL that names a **different Hudu instance** keeps the preferences
  (directions, deactivation policy, contact field map, autoSync,
  password_access) and drops what named records in the old instance:
  `companies_cache`, `asset_layout_type_map`, `contact_sync.layout_ids` and the
  `last_sync` report (with `last_synced_at` / `last_full_sync_at`). Reusing a
  layout id across instances points the contact sync at whatever layout 21
  happens to be in the new one. The reference cache is cleared for the same
  reason. Sameness is `buildHuduApiBaseUrl` equality, so a trailing slash or an
  `/api/v1` suffix is not a different instance.
- The card **says so**: the connect success line names what was cleared and
  what was kept. A silently emptied layout map is worse than a long sentence.
- Mapping rows (`tenant_external_entity_mappings`) are NOT deleted on an
  instance change — deleting links is irreversible and the ordinary stale sweep
  reports them on the next run.
- Pinned by a DB-integration test against a real `hudu_integrations` row
  (`hudu-connect-settings.integration.test.ts`). A mocked repository cannot
  show which column the statement wrote, which is exactly how this shipped.

## 10. A KB article may be restricted to particular clients

A general knowledge-base feature, not a Hudu one: an article may be limited to
one or more clients. The default is no restriction, and an existing article
behaves exactly as it did.

**Stored fail-closed, in two parts.** `kb_articles.client_scope` is
`'all' | 'restricted'` (default `'all'`), and `kb_article_clients`
(tenant, article_id, client_id) names the clients of a restricted article.
"Restricted with zero rows" is visible to NO client. The emptiness is never
read as "all": deleting or merging a client would otherwise publish an article
to everyone, which is the opposite of what the restriction is for. A client
merge moves the rows (to the surviving client, de-duplicated); a client delete
removes them and leaves the article restricted — hidden, not public.

- Citus-safe like the rest of the KB: distributed on `tenant`, composite
  primary key `(tenant, article_id, client_id)`, composite FKs to `kb_articles`
  (CASCADE) and `clients`. Both FKs are added AFTER `ensureTenantDistribution`
  (through `ensureCompositeFk`), because whether Citus can enforce a key is
  only knowable once both sides have their final distribution state: probing
  first left the table local against two distributed parents, so BOTH
  constraints were skipped and the documented cascade held on plain Postgres
  only. Verified on citus:12.1 and on plain Postgres — both FKs present, the
  table distributed, `up()` idempotent, and deleting an article taking its
  restriction rows with it. Registered wherever `kb_articles` is: the tenant
  table manifest and metadata, the FK list, operational write tables, the
  workspace mapping + migration UI, and the tenant-deletion order.
- `restricted` is **refused with audience `public`** (server-side, in one
  predicate both the actions and the REST service call), because "public" means
  the whole internet and a per-client list cannot narrow it. The UI says so.
- Internal staff always see every article. The restriction narrows client
  readers and the co-managed seat technician, nothing else.

**One predicate, every read path.** `@alga-psa/authorization/knowledgeBaseClientScope`
owns both facets — the SQL one (`applyKbArticleClientScopeSql`, an
`client_scope = 'all' OR EXISTS(kb_article_clients …)`) and the record one
(`kbArticleVisibleToClients`) — so a list and a detail read cannot disagree.
Wired into:

- the client portal (`client-kb.ts`): the list AND its total count, the single
  article by id and by slug, feedback, the category list and the tag list — a
  category or tag used only by another client's article must not appear;
- `shared/lib/documentAuthorization.ts`: the record check and the SQL scope,
  including a published article's children (its embedded images). A direct
  document or file URL is refused the same way, and a `document_associations`
  row pointing at a client does not bypass the article's restriction — the
  Hudu import creates exactly such a row;
- `packages/search`: the indexer stores the scope and the allowed clients in
  the document's metadata, the ACL predicate narrows on them, and the
  per-hit verifier re-asks the predicate. Changing a restriction republishes
  `KB_ARTICLE_UPDATED`, so the article is re-indexed;
- `server/src/lib/api/services/KbArticleService.ts` (REST): reads are narrowed
  and create/update accept and validate `clientScope` / `clientIds`;
- `packages/authorization/src/knowledgeBaseReadAuthorization.ts`: the kernel
  adapter grows the client-scope facet, carried by a new record guard
  (`client_scope_in_scope`) that the co-managed seat's
  `knowledge_base_article:read` policy now names next to `external_audience`.
  Guards for one resource+action are ANDed, so a seat technician reads
  `client`/`public` articles that are unrestricted or restricted to THEIR
  client, and nothing else. `builtinClientResolvers.ts` keeps
  `knowledge_base_article` out of the `tagged_entity` resolver — the article's
  clients are a join table, not a single column — and says why;
- `packages/tags/src/lib/tagReadScope.ts`: unchanged on purpose, and now says
  why. A `tagged_entity` resolver is a single client COLUMN and an article's
  clients are a join table, so `knowledge_base_article` stays unlisted there —
  which is STRICTER than the restriction asks (a narrowed subject reads no
  article tag at all through those lists, as before). The KB surfaces' own tag
  lists narrow through the article read scope, which carries the restriction,
  and the portal's tag list carries it directly.

The reader's client ids always come from the server: the portal's authenticated
client, or the seat's arrangement. Never from the browser.

**UI.** The article editor offers "Visible to: All clients / Selected clients"
with a multi-client picker, shown for every audience a per-client list can
narrow — that is, all but `public` (where the save path forces `all` and the
editor says why). Internal counts: it is what the co-managed seat technician
reads, and a Hudu-imported article is an internal restricted draft, so hiding
the control for internal left that article's own restriction invisible to the
person editing it. The list shows
the restriction (naming the clients, and calling out a restricted article with
none) and can filter by client. "New Article" creates the article and opens
that editor straight away, so there is no separate create dialog to put the
control in; the file IMPORT dialog keeps creating unrestricted internal drafts,
which an editor pass restricts. Same write permission as editing the article,
and client ids are validated to belong to the tenant.

One adjacent fix the by-slug case needed: the portal's single-article lookup
compared the key to `article_id` (a uuid column) and to `slug` in one `OR`, so
Postgres refused the whole statement for any slug ("invalid input syntax for
type uuid"). The id branch is now asked only when the key could be an id, which
is what makes the documented by-slug read — and its restriction — real.

## 11. A pulled Hudu article IS a KB article

Importing an article used to create a `documents` row under `/Hudu KB` and no
`kb_articles` row, so it appeared in neither the knowledge base, the review
flow nor the client portal. That misses the point of the import.

- The pull creates the document **and** its article in ONE transaction, through
  the shared `createKbArticle` model (no second creation path). One
  transaction, not two steps, because `reconcileOrphanedKBDocuments` inserts a
  default article for any `/Knowledge Base` document that has none and would
  otherwise race the import and win — losing the client restriction.
- New imports live where KB articles live (`/Knowledge Base`), not in the
  locked `/Hudu KB` folder.
- Defaults: status `draft`, audience `internal`, and **restricted to the one
  AlgaPSA client mapped to the article's Hudu company**, so switching it to the
  client audience later exposes it to that client only. A central-KB article
  (no company) is unrestricted, also an internal draft.
- `kb_sync.new_article_status` (`draft` | `published`) and
  `kb_sync.new_article_audience` (`internal` | `client`) let an admin change
  those defaults. They affect NEW imports only, and a Hudu **draft** always
  arrives as a draft whatever they say.
- Later syncs update the **title and body only**. Status, audience,
  restriction, category and slug are never touched again: they are the
  tenant's editorial decisions, made after the import.
- An archived or vanished Hudu article keeps the existing `stale` handling and
  is surfaced in the KB list. Nothing is auto-deleted.
- **Documents already imported into `/Hudu KB`** are converted on the next
  sync: each linked document gets the article it should have had, keeping its
  `document_id`, mapping row, fingerprints and any user edits. Idempotent, and
  the conversion writes no content, so it is not an AlgaPSA edit: it neither
  pushes to Hudu nor parks a conflict. The folder path is left as it is for an
  already-imported document — moving a document a tenant may have filed
  somewhere is not ours to do.
- **Push scope** is now stated in KB terms: "push new articles" means articles
  restricted to exactly the one mapped client (or unrestricted ones for the
  central KB, under the §6 ownership rule). An article restricted to SEVERAL
  clients, or an unrestricted one, is never pushed into a single company's KB:
  the wrong destination cannot be taken back. The restriction is the whole
  test: an article written in the KB editor has no `document_associations` row,
  so demanding one as well meant the push only ever carried articles Hudu had
  sent us first. A document explicitly associated with a DIFFERENT client is
  still withheld, and documents in the legacy `/Hudu KB` folder (no article, no
  restriction) still need the direct association. Drafts are pushed only with
  `include_drafts`. Two-way edits and conflict parking are unchanged and cover
  edits made in the KB editor, because the body still lives in
  `document_block_content`.
- Deleting the KB article in AlgaPSA deletes neither the Hudu article nor the
  link's history: the mapping is flagged `stale` + `alga_missing` exactly as a
  deleted document is, and the article is never re-imported.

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
fingerprints stored on the mapping row (§4).

**When both sides advanced since the last sync, NOTHING is written.** There is
no `conflict_winner` setting: an auto-pick ("AlgaPSA wins", applied the moment
the conflict was noticed) destroyed the other side's edit on a schedule nobody
was watching, and the flag it left behind arrived after the data was already
gone. Instead the mapping row is parked:

- `conflict: true` + `conflict_at`, plus a snapshot of each side's live
  `updated_at` (`conflict_alga_updated_at` / `conflict_hudu_updated_at`);
- the link is **inert in BOTH directions** while it is parked — no field
  writes, no Hudu writes, no deactivation mirroring — exactly like a parked
  fuzzy suggestion (§2a);
- it is counted in the run summary (`conflicts`) on every run, so the backlog
  keeps being reported, and badged "Conflict" in the sync card;
- an operator resolves it per link with `resolveHuduContactConflict` /
  `resolveHuduKbConflict` (`winner: 'alga' | 'hudu'`), behind the same
  `withHuduSettingsAccess` gate as every other write on those cards
  (msp-only + `system_settings` update + EE `INTEGRATIONS` tier).

Resolution writes no record itself. It records the LOSING side's change as
already seen (stamping the recorded timestamp from the snapshot), so the next
run's `resolveSyncWinner` reports the chosen side as the only one that moved
and the ordinary sync path applies it — which also stops a resolved record
being re-flagged on sight. The card says so and offers "Sync now".

Conflicts are never silently dropped and never merged field-by-field — a
half-merged contact is worse than a loud conflict flag.

## 1a. An AlgaPSA edit must reach Hudu

The pull phase runs first and, in `two_way`, stamps what it has learned. It may
only ever acknowledge **Hudu's** clock:

- echo-suppressed (the Hudu record is identical to the one we last applied) ⇒
  stamp `hudu_updated_at`;
- Entra-won (§2, the Hudu change is declined) ⇒ stamp `hudu_updated_at`.

Neither may stamp `alga_updated_at`. Doing so recorded the AlgaPSA row as
synced when nothing had been synced, so the push that follows computed
`algaChanged: false` and skipped — `two_way` silently dropped **every**
AlgaPSA-side edit whose Hudu counterpart had not moved, which is most of them.
The mirror of the rule holds on the push: when a `two_way` push is
echo-suppressed (identical body AND Hudu unmoved) there is nothing left to
send, so it stamps `alga_updated_at` — otherwise a later Hudu edit read as
"both sides changed" and parked a conflict over a change that had already been
delivered. That stamp is `two_way`-only: a `push` run computes no winner, so
re-stamping every unchanged record on every run would be pure write
amplification on the default direction.

## 2. Entra-won rule (contacts)

A contact with an **active** `entra_contact_links` row is owned by the Entra
sync. For those contacts:

- `pull` / `two_way` **never write** contact fields from Hudu. The mapping row
  is still created/refreshed (so the deep link and the push direction work) and
  the skip is counted as `entraSkipped` in the summary.
- `push` is unaffected: Entra → AlgaPSA → Hudu is the intended chain.

This keeps one writer per field and avoids the Entra reconciler and the Hudu
pull fighting over `full_name`/`email` on every run.

## 2a. No silent fuzzy links, and no resurrections

The matcher offers three sources (existing mapping → exact email → fuzzy name
≥ 0.85). An **unattended** run may only auto-link the first two. A fuzzy-name
candidate is parked as a mapping row with `sync_status = 'suggested'`:

- inert in BOTH directions (no field writes, no Hudu writes) until a human
  confirms it (`confirmHuduContactMapping`) or clears it;
- counted once per record as `needsReview` in the run summary, and badged
  "Needs review" in the contact-sync table.

Writing Hudu's email/role/notes/phone onto a same-ish name is unrecoverable,
and creating a second contact for a near-identical name is just as wrong, so
the sync does neither.

**The matcher runs for the whole run, not for the pull.** It is what stops the
push creating a record that already exists, so a push-only direction consults
it exactly as the pull does: an exact email match adopts the existing Hudu
person (recorded as `match_source: 'email'`), a fuzzy name is parked for
review, and only a contact with no candidate at all is created in Hudu. Scoped
to the pull branch it left the DEFAULT direction duplicating every contact
already in the designated layout on the very first run — and §9 gives AlgaPSA
no way to delete a Hudu person again. When the adopting link cannot be written
(someone else just claimed that person) the contact is counted `failed` and
waits for the next run; creating the person anyway is the duplicate the link
exists to prevent.

**A shared mailbox is not a person — in either direction.**
`contact_kind = 'shared_mailbox'` (support@, billing@) is a routing address
that ClientContactsList, the portal tab and the bulk invitation dialog all
treat as not-a-person; the push agrees and never creates or links one.

Shared mailboxes are still READ, because the address is taken: a tenant-wide
unique email means the pull cannot create a second contact for a Hudu person
who shares it. But it must not adopt the mailbox either — writing that person's
name, role, phone and notes onto `Support Mailbox` is the same mistake as the
push planting a "Support Mailbox" person in the customer's People layout, only
backwards. So an exact address match to a shared mailbox is **parked** exactly
like a fuzzy name: `pending`, inert in both directions, counted as
`needsReview`, badged "Needs review" with the per-record line naming the
mailbox. A human can confirm the link (and both directions then maintain it, as
they do for any hand-made link) or unlink it; nothing is written on its own.

Two more rules in the same spirit:

- **No resurrections.** The pull never sets `is_inactive: false` just because
  a person is live in Hudu. A contact a tenant deactivated on purpose is only
  reactivated on a genuine archived→live transition (tracked as
  `hudu_archived` on the mapping row) and only under the `mirror` policy.
- **No phone deletions.** `ContactModel.replacePhoneNumbers` replaces the whole
  set, so the pull merges instead: a number already on the contact writes
  nothing, a new one is added as the default with every existing row kept
  (demoted to non-default). An office DID is never lost to a cell number.
- **Every pulled change is announced, phones included.** The pull reports its
  patch keys to `trackContactUpdates` exactly as the UI's own update action
  does — `phone_numbers` among them. Withholding that key made a phone-only
  pull publish nothing at all (`buildContactUpdatedPayload` drops `updated_at`,
  so the fallback produced an empty `updatedFields`), which left the contact's
  new number out of the search index — phone tokens are part of the indexed
  body — and fired no CONTACT_UPDATED workflow.
- **A dangling link is not a failure.** When the AlgaPSA contact (or document) a
  link names has been deleted by hand, the row is flagged
  `stale` + `alga_missing` once and skipped from then on. Counting it `failed`
  reported a permanent failure on every later run, and re-creating the record
  from Hudu would resurrect something the tenant deleted. The mirror case —
  the Hudu person/article is gone — is skipped by the push (writing to the dead
  id 404s on every run) and flagged by the end-of-run sweep.

## 2b. The FIRST link decides by newest-wins, like every later run

`two_way` resolves each record with `resolveSyncWinner`, which compares both
sides' live `updated_at` against the pair recorded at the last sync. The run
that *establishes* a link has no such pair, and that case has to be handled
explicitly (`recordedSyncTimestamps`):

- a link with **no fingerprint** in either direction has never synced, so both
  recorded timestamps are reported as unknown and the decision falls back to
  plain newest-wins on the live pair;
- the recorded timestamps are only treated as history once `last_pull_hash` or
  `last_push_hash` is there to say a sync really happened.

Without that rule the half-stamped creation metadata (the pull writes Hudu's
`updated_at` and no AlgaPSA one) made `algaChanged` true and `huduChanged`
false for *any* live pair: the first `two_way` run pushed AlgaPSA's older
values over the Hudu person it had just linked, with no conflict flag and no
copy of what Hudu held. A contact the pull **creates** from a Hudu person is a
second case of the same thing — it IS the projection, so both fingerprints are
stamped immediately instead of letting the push write it straight back.

The same run must also not fight itself: both cores keep their mapping caches
coherent (`stamp` merges each metadata patch into the in-run maps), and the
push reads the contact row as the pull left it. Handing the push the pre-pull
copy defeated echo suppression entirely — for KB articles that meant
re-asserting the lossy HTML round trip of an article nobody had edited.

## 3. People-layout designation

A Hudu asset layout is designated as a *contacts* layout through the existing
asset-layout map (`settings.asset_layout_type_map`) using a new sentinel
`__contacts__`, a sibling of the existing `excluded` sentinel:

```json
{ "7": "workstation", "21": "__contacts__", "18": "excluded" }
```

The sentinel is deliberately NOT slug-shaped. `generateAssetTypeSlug` produces
`^[a-z][a-z0-9_]*$`, so a tenant who used the one-click "create asset type from
this layout" on a layout named **Contacts** already holds the slug `contacts`
in this map. A slug-shaped sentinel would have re-read their device layout as a
People layout on upgrade: assets stop importing, devices start feeding the
contact sync. A leading underscore cannot collide.

Consequences:

- `resolveAssetTypeForLayout` treats the sentinel like `excluded` — it never
  resolves to an asset type.
- The asset import paths (`importHuduAssetCore`,
  `importUnmatchedHuduAssetsCore`) skip contact-designated layouts with the
  typed code `layout_contacts`, so a People asset can never land in the asset
  table as a device.
- `contact_sync.layout_ids` is the *effective* list of layouts the contact sync
  reads; when it is empty the designated layouts from the layout map are used.
  Explicit ids win so an admin can narrow the sync without un-designating a
  layout.
- **The contact sync's own scope is what the asset import honours**, not the
  designation alone (`huduContactOwnedLayoutIds`: every designated layout, plus
  the explicit picks of an ENABLED contact sync). A layout an admin picked in
  the contact card but never designated was read as People by the contact sync
  AND imported as devices by the asset import — one person, two records, no
  delete path for either. A disabled contact sync reads nothing, so its picks
  never block an import. The contact card also warns on an undesignated pick,
  because the import exclusion is otherwise invisible from there.
- Designating a layout does **not** retire assets a tenant already imported
  from it (before the designation existed, that import was allowed). Those
  people then exist twice: an asset AND a contact. Deleting one copy is the
  tenant's call, not ours, so the asset sync keeps them fresh and names them in
  a warning log (`mapped assets come from a contact-designated layout`,
  with the asset ids and the hint to clear those asset mappings). Silently
  refreshing both halves with no trace is what we are avoiding.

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

Hudu **raises** on a label the layout does not define
(`422 Invalid field names: …`, verified live — see SMOKE-2026-12-05.md §1),
which fails the write for every contact of that client, not just that field.
The push therefore reads `GET /asset_layouts/{id}` and drops unknown labels,
logging them once. It reads the layout **the target person actually lives in**
(`asset.asset_layout_id`), cached per layout for the run, not the first
designated layout: with two People layouts designated, filtering a layout-22
person against layout 21's labels dropped fields that layout really has and
sent one it does not — a 422 on that contact on every run. New people are
created in the first designated layout. The push fingerprint is computed from
the UNFILTERED AlgaPSA payload so it stays comparable whatever the layout
currently defines.

Suggestions come from `GET /asset_layouts/{id}` and are label-first,
type-second: `Email`/`E-mail`/`Mail` → `email`, `Cell`/`Mobile`/`Phone` →
`phone`, `Title`/`Role`/`Job` → `role`, `Note` → `notes`. A `Email`-typed or
`Phone`-typed field matches as a fallback when no label hits.

Mapping rows (`tenant_external_entity_mappings`) carry, in `metadata`:

- `hudu_name`, `hudu_email`, `url`, `stale` — display + lifecycle;
- `last_pull_hash`, `last_push_hash` — stable hashes of the last payload
  applied in each direction. **Echo suppression**, and it has to be
  SYMMETRIC to work: the two hashes are over different shapes (a Hudu
  projection vs a Hudu write payload) and can never equal each other, so
  every write stamps BOTH — the pull records the push-shaped hash of what it
  just wrote, the push records the pull-shaped hash from Hudu's own response.
  A direction only ever compares its own shape against its own fingerprint.
  Comparing across shapes (the first cut of this) is dead code that silently
  suppresses nothing;
- the pull-side hash check applies to `two_way` only: a pull-only sync never
  writes to Hudu, so there is no echo to suppress and Hudu stays authoritative
  over local edits. The push-side check also requires Hudu not to have moved
  since we recorded it (`hudu_updated_at`), so a Hudu-side edit under `push`
  is re-asserted rather than ignored;
- `*_updated_at` is read back from the row AFTER the write. Stamping a
  run-start timestamp makes the record look locally edited on the next run —
  which, combined with the lossy HTML round trip, is how a two_way run
  overwrote an untouched Hudu article;
- `hudu_archived`, `match_source`, `match_confidence` — the archived→live
  transition and how the link was established (§2a);
- `hudu_updated_at`, `alga_updated_at`, `last_synced_at` — the newest-wins
  comparison inputs;
- `conflict` / `conflict_at` — set when both sides advanced.

## 5. Conversion limits (KB articles ⇄ in-app documents)

HTML → BlockNote uses the KB import's parser, `htmlToBlocks` from
`@alga-psa/jobs/handler-utils/kbImportBlocks`, so a Hudu article yields the same
blocks an uploaded `.html` file would. BlockNote → HTML is a deliberate,
conservative serializer in `articleContent.ts` rather than BlockNote's own
`blocksToFullHTML`, because the round trip has to survive Hudu's sanitizer and
stay readable in Hudu's editor.

**Not** the shared `convertHtmlToBlockNote`, which this phase shipped with
first: it loads `@blocknote/server-util`, whose Tiptap/React subgraph evaluates
React's `createContext`. The settings action, the tenant sync and the daily
auto-sync all run in Next's server (react-server) build, where that symbol does
not exist, so EVERY KB pull failed with "createContext is not a function" while
the unit tests — plain Node, with a full React — stayed green. A dynamic import
did not help; it only moved the crash to the first conversion. The parser we use
instead is htmlparser2-based and touches no React, the same reason
`shared/lib/utils/markdownToBlocks.ts` exists next to `contentConversion.ts`.
The inbound-email path keeps `convertHtmlToBlockNote`: it runs in the
email-service process, not in Next.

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
- Underline (`<u>`) has no style in this parser, so Hudu underlining arrives as
  plain text on pull. A block underlined in the app's own editor still
  round-trips, because the serializer writes `<u>` for it.
- A link arrives as an inline STYLE (`styles.link.href`) rather than a link
  node — the shape the KB file import has always stored. The push serializer
  writes an `<a>` for both shapes; missing that turned every pulled link into
  bare text on the way back to Hudu.
- One article's conversion is capped at 5 s of wall clock (the REST KB path's
  budget). A body that exceeds it fails that one record, with the reason on the
  card, rather than stalling the rest of the tenant's sync.

### 5a. `block_data` has TWO stored shapes, and the push must read both

This is the one thing the original plan got wrong, and it cost customer data in
review rather than in production.

`document_block_content.block_data` holds **either**:

1. a **BlockNote array** — `[{ type: 'paragraph', … }]`, what the KB pull writes;
   or
2. a **ProseMirror/TipTap document** — `{ type: 'doc', content: [...] }`, what
   the app's own editor stores.

The trap is how a document moves from (1) to (2). `CollaborativeEditor` detects
a BlockNote array, converts it with `blockNoteJsonToProsemirrorJson`, and
**persists the conversion** right there in its init effect — so every article
this sync pulls is rewritten to ProseMirror the first time somebody **opens**
it. No edit of any kind is required; looking at it is enough.

The push originally read only shape (1). For shape (2) its reader returned no
blocks, the serializer turned "no blocks" into its non-empty-body fallback
`<p></p>`, and the run issued `PUT /articles/{id}` with that body — replacing
the customer's real Hudu article with an empty paragraph, counting it as
`pushedUpdated`, and reporting success. It cannot be undone from AlgaPSA. The
sequence needed no misconfiguration: enable `two_way`, pull an article, open it
once, wait for the next run.

The rules now:

- `readDocumentBlocks` reads **both** shapes. `proseMirrorToBlocks` is the
  inverse of `blockNoteJsonToProsemirrorJson`, covering its whole vocabulary:
  paragraph, heading (`attrs.level`), bullet/ordered lists with nesting,
  `codeBlock`, `blockquote`, `horizontalRule`, `image`, tables
  (`tableRow`/`tableHeader`/`tableCell`), `hardBreak`, mentions, the
  bold/italic/underline/strike/code marks, `link` marks, and the legacy
  snake_case node names `normalizeProsemirrorJson` repairs.
- **A body we cannot read is refused out loud.** Anything that is neither shape
  (unparseable JSON, a bare object) fails that one record with a readable issue
  and writes nothing. Serializing an unknown shape as an empty body is never
  acceptable: the write is destructive and irreversible from our side.
- **An empty AlgaPSA document never blanks a non-empty Hudu article.** A
  document row can simply have no block content, which is nobody's editorial
  decision, so the push refuses and says so. If the article's body is already
  blank there is nothing to protect and the write proceeds. Deliberately
  emptying an article stays a Hudu-side action.
- **That refusal tests the body we would send, not the block count.** The first
  version of the guard asked `blocks.length === 0`, which the one empty shape
  that actually reaches it never satisfies: `blockNoteJsonToProsemirrorJson`
  falls back to `emptyDoc()` — `{type:'doc',content:[{type:'paragraph'}]}`, a
  single EMPTY paragraph — whenever it cannot read the stored blocks, and the
  editor persists that on open. One block is not zero, so the guard passed and
  the serializer's `<p>&nbsp;</p>` went out over the real article as a
  successful update: the same irreversible loss the rule above exists to stop,
  reached by the commoner route. The condition is now
  `!huduArticleHasBody(content)`, evaluated on the serialized HTML, which also
  covers a whitespace-only paragraph and any block that renders to nothing.
  It stays narrow on purpose — a text-free body a reader would still see (an
  image, a table) pushes normally, since refusing it would lose data the other
  way.
- Detection and the ProseMirror vocabulary are re-implemented in
  `articleContent.ts` rather than imported from `@alga-psa/documents`, for the
  same react-server reason the pull parser is (that package is React
  components plus this lib).
- Checklist fidelity is a content-preserving limit in this direction too: the
  BlockNote→ProseMirror conversion encodes `checkListItem` as a bullet whose
  text begins `[x] `/`[ ] `, so it returns as a bullet carrying that literal
  marker.

## 6. Scope of the KB sync

- `pull`: per mapped client, Hudu company articles → in-app documents, filed
  under the `/Hudu KB` folder path and associated to the client via
  `document_associations`. Optionally the central (no-company) KB as
  tenant-level documents, behind `kb_sync.include_central`.
  - The folder path is **rooted**, like every other folder path in the
    documents system (`/Contracts`, `/Assets/<id>`). The folder tree splits on
    `/` and re-joins with a leading slash, and the list filters
    `folder_path = '<path>' OR folder_path LIKE '<path>/%'`, so an unrooted
    `Hudu KB` produced a `/Hudu KB` folder that matched none of the documents
    stored in it: a folder that always read "0 documents" and showed nothing
    when opened.
  - An article whose link names **another** realm (it moved between Hudu
    companies, or the client was re-mapped) is recognised and re-aligned, not
    imported again. The realm-scoped mapping query alone could not see that
    row, so the pull looks rows up by the fetched article ids as well; without
    it the pull created a second document and then failed the link — one orphan
    document per run, for ever.
  - A pull that rewrites a document publishes `DOCUMENT_UPDATED`, drops the
    cached preview (it is rendered from the block content) and, on create,
    publishes `DOCUMENT_ASSOCIATED` like every other writer of
    `document_associations` — workflows subscribe to it.
- `push`: documents that already carry a Hudu mapping **in this realm**, plus
  (when `push_unmapped` is on) documents in the designated folder that belong
  to this realm. "Belong" is the whole safety rule:
  - a company realm takes only documents associated with that client;
  - the CENTRAL realm takes only documents that belong to NO client at all.
    Hudu's central KB is shared across every client in the instance, so a
    client's own documentation must never be copied there (the first cut
    scanned the folder with no client filter and copied each client's documents
    into the central KB — and since the mapping row already existed for its own
    realm, the link was refused and the next run created another copy);
  - "belongs to a client" is **not** just a direct `client` association.
    `createBlockDocument` associates a new in-app document with the one entity
    it was written from, so a runbook authored on a ticket, asset, contact or
    contract page carries only that row — and reading `client` rows alone
    called it tenant-level and published it to the shared central KB anyway.
    The gate uses the same ownership set the app's own document authorization
    resolves (`resolveAssociationTargetClientIds`: client, contact, ticket,
    project_task, contract, quote, invoice, sales_order, opportunity, asset).
    Such a document is **withheld and counted**, never routed by guesswork: its
    destination is ambiguous and the wrong guess cannot be undone from
    AlgaPSA. Attach it to its client to sync it. The test applies to documents
    the central realm has ALREADY linked as well, so a link made before the
    rule existed stops re-publishing that document on every run;
  - a document already linked to another realm's KB is skipped (counted) and
    never created a second time.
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

Every reader of that summary reports the phases separately: the "Sync &
automation" card labels the asset counters as assets and adds a line per phase
(a run that created 40 contacts must not read "0 created"), and the job handler
logs the phase counters too, since an unattended run is the one nobody watches.
**Every** reader means the finish toast as well — it prints the same per-phase
sentences the card does, because "Sync all" runs the contact and KB phases and
an asset-only toast claimed "0 created" over a run that had just created 40
contacts, contradicting the card it sat on top of.

**A phase-scoped run never rewrites another phase's report.** `settings.last_sync`
is one blob read by one card, so "sync contacts now" (`phases.assets = false`)
would otherwise store a fresh blob whose asset counters are this run's zeroes —
wiping what the last real asset run found and dating it now. Instead:

- the summary records `phases: { assets, contacts, kb }` — what this run
  actually covered;
- a phase that was **scoped out** keeps the stored numbers (asset counters,
  `contacts`, `kb`). A phase that is **disabled in settings** is a different
  thing and stays absent;
- `last_full_sync_at` moves only when the asset phase ran, so the card's
  "Last run <at> — assets: …" line stays the asset run's own timestamp. When no
  asset run has happened at all, the card says nothing about assets rather than
  reporting zeroes or "no run yet" over a contact phase that did run;
- `summary.stale` belongs to the **asset** phase alone and is carried forward
  with the rest of the asset counters. The contact and KB phases count their
  own stale links inside `summary.contacts` / `summary.kb`; adding them to the
  top-level field made one number a cross-phase total that whichever phase ran
  last overwrote.

**A failure count is not a diagnosis.** The contact phase returns `issues[]` —
one line per record it could not sync, naming the record and the reason — which
the engine prefixes with the client id into `summary.errors` (budgeted at 20
lines per run, 10 per client, since the summary is stored jsonb). The contact
card renders them under "Some records could not be synced". The case that makes
this worth having is a Hudu person whose email already belongs to a DIFFERENT
client's contact: emails are unique per tenant, so `ContactModel.createContact`
refuses it on every single run, and the only account of it used to be one
server-log line nobody reads. The message names the owning contact and its
client, read on the failure path only.

The run buttons' own copy says what they do: "Import all"/"Sync all" run every
phase that is switched on — contacts and KB included — and a phase whose
direction sends to Hudu writes records there. Copy promising an assets-only
import had an admin pressing a button that creates records in their Hudu.

**And the permission follows the work.** Those two buttons are gated on `asset`
create/update, which was the whole job when the engine only touched assets.
Now the engine also creates contacts, creates documents and writes people and
articles into Hudu — work that every contact/KB action gates on
`system_settings` update. A caller without that permission therefore gets an
**asset-scoped** run (`phases: { assets: true, contacts: false, kb: false }`):
the asset phase they are entitled to, and nothing else. An admin who holds
`system_settings` update passes no phase scope at all, so the full-run path and
its stored summary are byte-identical to before. The finish toast reports only
the phases the run actually covered (`summary.phases`), because a scoped-out
phase carries the previous run's counters forward for the stored card and must
not be read as this run's work.

Pulled KB documents publish `DOCUMENT_UPDATED` so the search index picks them
up. `Document.insert` and the block-content writes fire no events of their own
— the same gap `clientNoteActions`/`contactNoteActions` close for notes — and
without it an imported article is unsearchable until the nightly
`search:reconcile`.

## 8. Verified live against a self-hosted Hudu

Checked on the local instance (`http://hudu.localtest.me`, Hudu's own
`asset_layouts`/`assets`/`articles` controllers read from the container) while
building this, because each one changes the code. The end-to-end run (push →
pull → re-run idempotence, both entity types, with the output and the cleanup
checks) is written up in **SMOKE-2026-12-05.md** in this folder:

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
  is passed (`company.assets` carries no default scope; verified against the
  local instance). The contact core therefore tests `archived === true` per
  record, in BOTH directions, and the fetch stays unfiltered because the pull
  needs the archived people to mirror the deactivation:
  - pull: flag the link `stale` + `hudu_archived`, deactivate the contact under
    the `mirror` policy, write no fields;
  - push: adopt no archived person as a contact's Hudu record (the candidate is
    parked for review, like a fuzzy name — restoring it in Hudu or replacing it
    with a new person is a decision with no undo), update no archived person,
    and never clear the `stale` flag the pull just set for it. Writing to a
    soft-deleted record filed a live contact's details where nobody in Hudu can
    see them, and in `two_way` the two phases flapped the Stale badge against
    each other within one run.
  - Flagged once, not re-counted: a People layout full of archived ex-staff
    would otherwise inflate the stale counter on every run.
  - The archive-mirror branch is reached only for a live person, so a
    deactivated contact never re-archives a record that is already archived.
- Hudu's **article** index is `.kept`-scoped (`articles.kept.page(...)`), so an
  archived article simply leaves the list: the KB core's `archived` test is
  defensive, and a vanished article is handled by the end-of-run stale sweep.
- **Article list payloads already carry `content`**, so the pull does not need
  a GET per article; `loadArticleBody` only falls back to
  `GET /articles/{id}` when a body is missing.
- Article writes are `{ article: { name, content, company_id?, folder_id?,
  enable_sharing? } }`; archive is `PUT /articles/{id}/archive`.
- **An unknown custom-field label is REFUSED, not ignored**:
  `422 {"error":"Invalid custom fields","details":["Invalid field names: …"]}`.
  One stale label in the field map therefore fails the push for every contact
  of that client, which is why the layout's live labels are read once per run.

## 8a. Manual links

Both entity types expose list / **set** / clear:
`setHuduContactMapping` + `confirmHuduContactMapping` (promote a parked fuzzy
suggestion) and `setHuduKbMapping`. Without a set, a link cleared by hand — or
one the matcher refuses to make on its own (§2a) — could never be
re-established from the UI, and the next pull would create a duplicate record
instead. Both also expose the conflict resolution of §1
(`resolveHuduContactConflict` / `resolveHuduKbConflict`).

What the cards actually wire today is **Confirm** (promote a parked fuzzy
suggestion), **Unlink** and the conflict resolution; `setHuduContactMapping` /
`setHuduKbMapping` ship as actions with no control of their own, so re-linking
an arbitrary pair still needs a caller. The duplicate-on-next-pull case above is
therefore covered for a parked suggestion but not for a link cleared by hand —
a picker for both is the follow-up.

The list is **paged** (50 rows, `limit` capped at 500) and reports the caller's
total, with the rows that need a human — parked suggestions and pending
conflicts — ordered first, then most-recently-synced. The settings cards render
every row they are handed, so an unbounded list shipped and rendered every link
a tenant has; the per-client asset table has been paged from the start and
these now match it.

## 8b. Every mapping surface is client-scoped, not just the run buttons

`system_settings` says WHO may administer the integration. It is tenant-wide
and is not a kernel resource type, so the closed baseline cannot deny it to a
co-managed seat technician whose role was widened to hold it
(`packages/co-managed/src/seatAuthority.ts`). The per-client run actions
therefore ask the authorization kernel for the client — and so must every other
mapping path, or the gate is decoration: a tenant-wide list of contact names,
emails and Hudu URLs is the same disclosure as running a sync on a client
outside the caller's portfolio.

One home, `mappingScope.ts`:

- **Lists narrow in SQL.** The contact list hands the kernel's compiled
  `contact` narrowing to BOTH the row query and the count, so the page and its
  total come from the same predicate; the KB list resolves the caller's clients'
  Hudu company ids and restricts the rows and the count to those realms.
- **Single-row writes ask `permits`** for the client behind the row:
  `confirmHuduContactMapping`, `resolveHuduContactConflict` and
  `clearHuduContactMapping` (by mapping id as much as by contact id) on the
  mapped contact; `setHuduKbMapping`, `resolveHuduKbConflict` and
  `clearHuduKbMapping` on the link's realm.
- **The central KB (`global`) stays in scope** for anyone who may administer
  the sync: it is the MSP's own documentation, not a client's. That is the rule
  the central-KB run path already follows.
- **Fail closed**: a realm whose client mapping is gone is refused rather than
  read as central, and a contact with no client is outside every portfolio (the
  kernel's own `contact` rule).
- Nothing changes for an ordinary admin: a tenant with nothing that can narrow
  takes the kernel's fast path and the queries are what they were.

## 9. Not in scope

- No backfill of existing contacts into Hudu on enable; the first run does it,
  visibly, with a summary.
- No field-level direction overrides (a per-field "Hudu wins" matrix). One
  direction per entity type.
- No deletion in either direction, ever. Missing/archived ⇒ `stale`.
