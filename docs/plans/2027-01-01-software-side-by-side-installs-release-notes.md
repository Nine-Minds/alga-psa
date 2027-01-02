# Software inventory: side-by-side installations

A device can now list more than one installation of the same program, for example two
versions of a runtime. Each installation has its own row, and you can edit or remove one
without touching the others.

**Check your custom roles.** Software imports from Tactical RMM and Datto RMM now need
permission to update assets as well as permission to update system settings. A custom role
that runs these imports with settings rights only is now refused. Add the asset update
permission to that role.

RMM syncs skip a program that arrives without a name and keep the rest of the list.

**Existing installs with software inventory need one manual step.** Software inventory is
read-only after the upgrade until an administrator runs it. New installs need nothing. See
[Finish the software inventory upgrade](../getting-started/setup_guide.md#finish-the-software-inventory-upgrade),
or the [appliance operator's manual](../../ee/docs/appliance/operators-manual.md#finish-the-software-inventory-upgrade).
