# Release note: client billing settings need the billing update permission

Changing a client's billing settings now requires the billing update permission. This includes payment terms,
billing cycle and schedule, credit limit, invoice delivery and template, billing contact and email, invoice copy
recipients, and billing profiles.

- Users without the permission can still edit every other client field. Tax region and currency stay editable.
- In PSA workspaces, roles can be given the permission in the role settings.
- API clients that create, change or delete billing profiles need the permission as well as client update.
- A workflow step or service request mapping that changes a billing setting needs the permission: for workflows,
  the user who published the workflow; for mappings, the user who applies them.
- Co-managed Admins can no longer edit these settings.
