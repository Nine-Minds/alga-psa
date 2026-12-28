# Document template permissions for MSP roles

Custom MSP roles that relied solely on `billing:*` permissions may lose access to document templates after this update. Add the grants that match each role’s responsibilities.

| Grant | Restores access to |
| --- | --- |
| `billing_settings:read` | List and view document templates and access applicable previews |
| `billing_settings:update` | Save templates, set defaults, and clear client overrides |
| `billing_settings:delete` | Delete templates |

Previews of existing sales orders also require `sales_order:read` where applicable. Document template operations are restricted to MSP users. Default MSP Admin and Finance roles keep their existing grants.
