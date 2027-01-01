# RMM, Huntress, Hudu and UniFi: who can do what

Device actions and integration settings now follow your roles, access rules and plan the
same way for every provider. Default role permissions have not changed.

## Check your roles

- **Device control.** Roles other than Admin need the remote command permission
  (`rmm:execute_command`) to reboot a device, run a script or open a remote session. This
  applies to every RMM provider. Access rules must also allow updating that device.
- **Merging clients.** Merging a client that has managed devices also needs the settings
  and asset permissions (`system_settings:update`, `asset:read` and `asset:update`), with
  no access rule that limits you to some clients or assets. Other merges need no extra
  permission.
- **Tactical webhook secret.** Viewing or rotating the secret needs settings update
  (`system_settings:update`), with no access rule that limits you on the Tactical
  integration.
- **Hudu passwords.** Revealing a password needs the credential reveal permission
  (`credential:reveal`) and the Credentials feature on your plan.

## Also new

- Huntress settings and mappings are for MSP users with the settings read or update
  permission.
- Changing an RMM organization's client needs access to both clients and to the devices
  that move.
- UniFi background sync and alert polling need the Advanced Assets feature on your plan.
- Tactical settings now have a **Rotate webhook secret** action.

## After you deploy

Rotate the Tactical webhook secret by following
[the rotation runbook](../runbooks/tactical-rmm-webhook-secret-rotation.md), then enter the
new value in Tactical. Tactical alerts are rejected until you do.
