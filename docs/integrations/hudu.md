# Hudu Integration (Admin Guide)

AlgaPSA connects to [Hudu](https://www.hudu.com/), an IT documentation platform,
so you can see a client's Hudu documentation and credentials without leaving
AlgaPSA. Companies, assets, and passwords are **pull-only**: AlgaPSA reads them
from Hudu and never writes them back. **Contacts** and **knowledge base
articles** can additionally be synced in either direction or two-way (see
[Contact and knowledge base sync](#contact-and-knowledge-base-sync)); both are
off until an admin enables them. AlgaPSA never deletes or un-archives Hudu
records. It is a **Pro** feature, and each tenant connects a single Hudu
instance.

## Connect to Hudu

Go to **Settings → Integrations → Hudu**. Enter your Hudu **base URL** and an
**API key**, then connect. AlgaPSA tests the connection before saving and reports
a clear error for a bad key (401), a wrong base URL (404), or an unreachable host.

The API key and base URL are stored as tenant secrets (`hudu_api_key`,
`hudu_base_url`). The key is never returned to the browser, so the form never
shows it again. To rotate the key, enter a new one; to keep the existing key,
change the base URL and leave the key blank.

**Disconnect** clears the stored credentials and marks the connection inactive. It
keeps your company and asset mappings, so reconnecting later does not start over.

## Map companies to clients

Open the **Company Mapping** manager in the Hudu settings. AlgaPSA auto-suggests
matches between Hudu companies and AlgaPSA clients, and you confirm or change
them. Mappings are stored in `tenant_external_entity_mappings` under
`integration_type = 'hudu'`, `alga_entity_type = 'client'`. A client must be
mapped before its Hudu documentation appears on its record.

## Map and import assets

Hudu groups assets by layout, not by type. In the **Asset Layout Map** settings,
assign each Hudu asset layout to an AlgaPSA asset type, or mark a layout
**Don't import** to skip it. You can also create a new custom asset type straight
from a layout, and AlgaPSA derives the type's fields from the layout's fields.

Once layouts are mapped, import assets individually or in bulk, then sync to pick
up later changes. A sync flags assets that were archived or removed in Hudu, and a
multi-source guard keeps a connected RMM as the authority for an asset's name and
serial number. The asset-import field mapping is documented in
[Custom Asset Types](../features/custom_asset_types.md).

## Contact and knowledge base sync

Two cards in the Hudu settings, **Contact sync** and **Knowledge base sync**,
each have their own enable switch and **Direction**: `pull` (Hudu to AlgaPSA),
`push` (AlgaPSA to Hudu), or `two_way`. Both are disabled by default; once
enabled, contacts default to `push` and the knowledge base defaults to `pull`.
Settings are stored on the Hudu integration (`contact_sync`, `kb_sync`).

### Change detection and conflicts

- Each link stores per-side fingerprints of the last synced state, so only
  records that changed are written and AlgaPSA's own writes are not echoed
  back.
- A change on one side only is applied automatically.
- A change on **both** sides is parked as a **Conflict**: nothing is written
  until an admin chooses **Keep AlgaPSA** or **Keep Hudu**. The choice is
  applied on the next sync (or immediately with the card's *sync now* action).
- Deletes are never mirrored. An archived or missing Hudu record is flagged
  **Stale**; deleting the AlgaPSA side flags the link and the record is not
  re-imported.

### Contacts

Contacts map to Hudu *People* assets. The **People layout** defaults to the
layouts set to **Import as contacts** in the Asset Layout Map; while contact sync
is on, those layouts are read as people and left out of the asset import. An
admin maps the Hudu field labels for email, phone, role, and notes (or uses
**Suggest from layout**) and chooses whether deactivations are mirrored.

- Only an exact, case-insensitive email match links automatically. Name-only
  matches are shown as **Needs review** until an admin confirms or unlinks them.
- Contacts owned by the Microsoft Entra sync never take field writes from Hudu.
- Archived Hudu people are never written to or adopted, and mailbox-style
  records are never auto-adopted as a person.

### Knowledge base

Hudu articles map to AlgaPSA **knowledge base articles** (not plain documents).

- A pulled article is created as a KB article in one transaction. By default it
  is an **internal draft restricted to the AlgaPSA client mapped to its Hudu
  company**; `new_article_status` and `new_article_audience` change those
  defaults for new imports only, and a Hudu draft always arrives as a draft.
- Later syncs update only the title and body. Status, audience, client
  restriction, category, and slug are never changed by a sync.
- **Include the central KB** also syncs Hudu articles with no company; they
  arrive unrestricted. **Include drafts** pulls Hudu drafts and allows AlgaPSA
  drafts to be pushed.
- **Push new articles** creates Hudu articles only for KB articles restricted
  to exactly the one mapped client (or unrestricted articles, for the central
  KB). An article shared by several clients is never pushed into one company.
- Push never blanks a Hudu article body. Hudu-hosted images stay as links, and
  blocks Hudu cannot represent are flattened to text.
- Documents imported by earlier versions into the `/Hudu KB` folder are given
  their KB article on the next sync, keeping their document, link, and edits.

KB articles now carry an optional client restriction (`client_scope`:
`all` | `restricted`, with `client_ids`), also exposed on
`/api/v1/kb-articles`. A restricted article with no clients is visible to no
client, and `public` articles cannot be restricted.

## Bulk import and daily auto-sync

Once companies and asset layouts are mapped, a **Sync & automation** card at the
bottom of the Hudu settings page lets you run a tenant-wide import or sync and
optionally schedule one every day.

### Manual operations

- **Import all mapped clients** — imports every unmatched Hudu asset across all
  mapped clients in one pass, using your asset-layout mappings. A summary toast
  shows the counts of assets created, updated, skipped, and failed when the run
  completes. Requires the `asset:create` permission.
- **Sync all** — refreshes the name, serial number, and Hudu custom-field values
  for every asset already linked in AlgaPSA, across all mapped clients. It does
  not create new assets. Requires the `asset:update` permission.

Both buttons are disabled while any sync is in progress.

### Daily auto-sync

Toggle **Daily auto-sync** to have AlgaPSA automatically import new assets and
refresh all existing ones for every mapped client at **02:00 UTC each day**.
The same run also executes the contact and knowledge base phases when those
syncs are enabled; each phase is gated and counted independently.
Flipping the toggle immediately starts or cancels the recurring background job —
no server restart needed. Requires the `system_settings` permission.

### Sync status

The card shows the live state of the most recent tenant-wide run:

- **Status badge** (Idle / Syncing / Completed / Error) — updates every few
  seconds while a run is in progress.
- **Last-run summary** — timestamp and counts of assets created, updated,
  skipped, and failed. Displays "No tenant-wide run yet." until the first run
  completes.
- **Error details** — when the last run ended in an error, the card shows the
  error text so you can diagnose the problem without checking server logs.

## View documentation and credentials

Once a client is connected, its record gains Hudu surfaces:

- **Hudu tab** — the client's Hudu assets and knowledge-base articles.
- **Knowledge Base** — articles pulled by knowledge base sync appear as regular
  KB articles under **Documents → Knowledge Base**.
- **Passwords tab** — the client's Hudu credentials. Values are hidden by default
  and revealed on demand. Each reveal is recorded in the audit log.
- **Documents** — a Hudu section on the client's Documents tab, plus a
  cross-client Hudu tab on the Documents page.

## Permissions

Connecting, disconnecting, and editing mappings require the `system_settings`
permission. Viewing a client's Hudu surfaces follows that client's documentation
access.

## Related topics

- [Custom Asset Types](../features/custom_asset_types.md) — how Hudu layouts map to
  asset types and how layout fields land on an asset.
- [Asset Management System](../features/asset_management.md) — the broader asset
  model the import writes into.
