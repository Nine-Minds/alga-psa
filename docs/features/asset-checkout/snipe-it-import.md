# Importing from Snipe-IT

If you track equipment in Snipe-IT, you can bring it into Alga PSA with its history: assets, who holds them now, past checkouts, licenses with their seats, and accessories, consumables and components as stock. The import reads from Snipe-IT and never writes to it. Checkouts that come across appear in [Assets → Checkouts](./checkouts.md#the-checkout-ledger) once the `asset-checkout` flag is on (see the [overview](./README.md)); the import itself does not need the flag.

## What comes across

The import pulls from Snipe-IT:

- Companies, locations and users
- Categories, manufacturers, models, status labels and suppliers
- Hardware (assets), including custom fields
- Open checkouts and checkout activity history
- Licenses, with their seats and seat holders
- Accessories, consumables and components

What happens to it in Alga PSA:

- **Hardware is matched against devices you already have** before anything is written, so equipment that your remote monitoring tool already created is not duplicated. Where a match is found, fields owned by the monitoring tool are protected.
- **Licenses** become licenses with their seat holders, so seats show up under [Licenses](./licenses.md).
- **Accessories, consumables and components** become stock, with one stock location for each Snipe-IT location. See [Client stock pools](./stock-pools.md).
- **Product keys are never pulled.** Enter them in Alga PSA yourself if you want them stored.

## Start an import

1. Go to **Settings → Import/Export** and select **Upload package**.
2. Set **Import source** to **Snipe-IT**.
3. Choose an **Import method**:
   - **Connect to Snipe-IT API (read-only)**: enter the **Snipe-IT base URL** (for example `https://assets.example.com`) and an **API token**. The token is used once for read-only requests during the pull. It is never stored, logged, or included in the migration package.
   - **Upload pulled Snipe-IT JSON files**: upload the JSON files saved with the `alga-migrate snipeit pull` command, including `hardware.json`. Use this when your Snipe-IT server is not reachable from the internet. Select only the documented Snipe-IT file names, one file per feed.
4. Leave **Source account key** as `default`, or set a short name of your own. Use the same key every time you import from the same Snipe-IT instance so matched assets keep their source identity.
5. Select **Pull & start import** (API method) or **Upload** (JSON files).

![The Upload migration package dialog with Snipe-IT selected, showing the import method, base URL, token and source account key](./images/snipe-it-import-dialog.png)

The API address must be a public `http://` or `https://` address without credentials in it, and redirects are refused. If Snipe-IT rejects the token, rate-limits the pull, or cannot be reached, you get a message saying which; check the base URL, the connection, and that the token has read permission.

The migration opens with the status **Needs configuration** and also appears in the migrations list. Nothing is created in Alga PSA at this point.

## Configure the migration

Select **Configure** and map the package's reference data to your organization, then select **Save configuration**:

- **Asset type mapping**: every Snipe-IT category on the imported hardware (for example *Laptop* or *Server*) must map to an asset type in Alga PSA, such as **Workstation** or **Server**. Unmapped types block the import.
- **Asset status mapping**: each Snipe-IT status label is pre-matched to an asset status by label and kind. Check the suggestions.
- **Supplier to vendor mapping**: optionally map Snipe-IT suppliers to existing vendors. Leave a supplier blank to match or create a vendor by its name.
- **Default client for orphaned records**: the client that contacts and assets are attached to when their Snipe-IT company cannot be resolved.

![The Configure step with asset types mapped and Emerald City chosen as the default client](./images/snipe-it-configure.png)

## Preflight: a dry run before anything changes

Open the migration and select **Run preflight**. A preflight is a dry run that checks every record against your organization and your configuration, and it creates nothing. It shows a **Plan** table with one row per kind of record:

| Column | Meaning |
| --- | --- |
| **Staged** | Records pulled from Snipe-IT |
| **To create** | Records that will be new in Alga PSA |
| **Matched** | Records that match something you already have |
| **To skip (already migrated)** | Records brought in by an earlier import, plus records you chose to **Skip** |
| **Conflicts** | Records that need your decision |
| **Blocked** | Records that cannot be imported until a problem is fixed |

Below the plan, **Blocking issues** must be fixed and **Warnings** are for your information, each with how many records are affected and sample records. You can download the preflight as **CSV** or **JSON**. Preflight again after you change anything.

**Run migration** stays unavailable until a preflight passes with no blocking issues and no unresolved conflicts. Below it, a message says how many blocking issues or unresolved conflicts are left.

![A preflight with one asset in conflict: the Plan table, the conflict row with Use target, Create new and Skip, the ASSET_TAG_CONFLICT blocking issue, and Run migration unavailable](./images/snipe-it-preflight-conflict.png)

### Resolve conflicts and choose field values

The **Reconciliation preview** lets you inspect each record by planned outcome (**New**, **Matched**, **Conflicts**, **Skipped**) and see why it matched: by existing import, serial number, MAC address, asset tag, hostname or name, email, name and address, or SKU.

A conflict happens when the identifiers point at different records, for example when a Snipe-IT asset's serial number matches one of your devices and its asset tag belongs to another. For each conflict, choose one of:

- **Use target**: treat the record as the existing one you pick.
- **Create new**: import it as a new record.
- **Skip**: leave it out.
- **Reset resolution**: undo your choice. The record shows **Resolved: skipped** (or the choice you made) until you reset it.

The preview refreshes as soon as you choose, and **Run migration** becomes available once nothing is left unresolved.

For a matched record, the field differences table compares the **Existing** and **Incoming** values and shows who owns each field: **RMM-owned**, **Importer-owned** or **Fill empty**. You can choose **Keep existing** or **Use incoming** for a field, and **Importer wins** forces the imported value.

![The field differences table for a matched server, with Existing, Incoming, Ownership, Resolution and Override columns](./images/snipe-it-field-differences.png)

When the run finishes, **Results** shows how many records of each kind were created, skipped or failed, with one row per source record. You can download the outcome as CSV.

## Running it again

You can import again from the same Snipe-IT instance at any time, for example to catch up after a cutover. Records already brought in by an earlier import, matched by the **Source account key**, are shown as **To skip (already migrated)** rather than duplicated, and the checkout history is not added twice. If nothing is new, the results say **Nothing imported**.

A record you skipped on an earlier run was never imported, so it comes back as a conflict on the next run. Decide on it again.

![A re-run of the same files: every imported record is To skip (already migrated), and the asset skipped last time is a conflict again](./images/snipe-it-rerun-skipped.png)
