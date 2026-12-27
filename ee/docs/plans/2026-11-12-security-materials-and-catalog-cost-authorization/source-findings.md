# Source findings (verbatim)
Lossless copy of every security follow-up card this plan consolidates. Do not edit; PRD.md and features.json are the working artifacts.

---

## Source card `dca6a08a-c7d1-52a0-a583-edd64f6cee76`: Security: authz in listTicketMaterials

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4029** · merge `652b202cdb7e` · review card `35993f30-0dce-524a-a24a-f4aeb346666e`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **authz** · high — `packages/tickets/src/actions/materialCatalogActions.ts:115-115` (`listTicketMaterials`)
   - Check: Ticket material actions disclose and mutate materials on policy-hidden tickets
   - Fingerprint: `packages/tickets/src/actions/materialCatalogActions.ts#listTicketMaterials`

   **Evidence**
   A user with coarse ticket permissions can call the material server actions directly using a hidden ticket UUID or material ID. listTicketMaterials checks only coarse ticket:read at packages/tickets/src/actions/materialCatalogActions.ts:115-119; addTicketMaterial and deleteTicketMaterial likewise stop at coarse ticket:update at :146-155 and :189-193. The shared list query returns every material plus catalog unit cost and currency at packages/inventory/src/lib/materials.ts:146-175, while add/delete perform inventory and billing-affecting writes without a ticket record decision. PR #4029 did not introduce this defect; the investigation found it elsewhere in the merged tree.

   **Suggested fix**
   Add an authorization-aware ticket-material transaction boundary: resolve the owning ticket, authorize read or update with the ticket kernel, then perform the material operation in that same transaction. Material-ID deletion must resolve its owning ticket before authorization.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.

Acceptance: the human review guide accounts for every security finding: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `a59e20af-0260-5d49-959e-e8e04f23061a`: Security: authz in addMaterial

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4007** · merge `347830292243` · review card `c68d617e-b3d3-5436-ad3a-e8101591b776`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **authz** · high — `packages/inventory/src/lib/materials.ts:210-210` (`addMaterial`)
   - Check: Caller-controlled client_id can place ticket material charges on another client
   - Fingerprint: `packages/inventory/src/lib/materials.ts#addMaterial`

   **Evidence**
   addTicketMaterial accepts client_id from the authenticated caller and spreads it into addMaterial at packages/tickets/src/actions/materialCatalogActions.ts:129-155. addMaterial loads the actual ticket and its client_id, but deliberately prefers input.client_id at packages/inventory/src/lib/materials.ts:201-213; it then persists that client on the material at :284-303 and associates inventory consumption with it at :336-349. There is no database constraint tying ticket_materials.client_id to the referenced ticket's client (server/migrations/20260101093000_create_ticket_project_materials.cjs:12-35). Automatic billing selects unbilled ticket materials by tm.client_id at packages/billing/src/lib/billing/billingEngine.ts:7405-7434, so a user allowed to add material to one ticket can supply another tenant client's UUID and cause the chosen quantity/rate to flow into that client's invoice. This was found elsewhere; the relevant files were unchanged by the merged PR.

   **Suggested fix**
   Remove client_id from the public ticket-material input. Derive it exclusively from the locked parent ticket inside addMaterial, and reject any internal caller-supplied client value that differs from the parent. Add a behavioral test proving a material cannot be attributed to a client other than its ticket's client.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `2055bd85-cc58-580e-b3ec-7238d5797470`: Security: authz in addTicketMaterial

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4095** · merge `0a8afbf2ca74` · review card `4e7f33eb-2abc-521d-b4f8-9ac8259b9720`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **authz** · high — `packages/billing/src/actions/materialActions.ts:91-91` (`addTicketMaterial`)
   - Check: Portal Client Admin users can create billable materials and consume inventory on arbitrary tickets
   - Fingerprint: `packages/billing/src/actions/materialActions.ts#addTicketMaterial`

   **Evidence**
   Not introduced by the merged PR; found by following client `billing:create` into MSP billing mutations. The catalog grants client Admin this permission (server/migrations/utils/permissions/catalog.cjs:96-97), and `addTicketMaterial` treats it as sufficient while accepting caller-controlled ticket, client, product, quantity, rate, and inventory-unit values (packages/billing/src/actions/materialActions.ts:79-100). The material service verifies only that the ticket and product belong to the tenant, not that they belong to the portal user's client; it also lets the supplied client ID override the ticket's client (packages/inventory/src/lib/materials.ts:201-220). It inserts an unbilled material at the supplied rate and consumes tenant inventory, including serialized units (packages/inventory/src/lib/materials.ts:284-349). A portal Client Admin can therefore target another customer's ticket, create a future charge, and reduce MSP stock. The required risk check returned `accepted:[]` and `sameFile:[]`.

   **Suggested fix**
   Make the MSP material action require an internal principal with MSP-audience `billing:create`. If client-created materials are a supported feature, expose a separate portal action that derives the client from the authenticated contact, verifies ticket visibility, rejects a caller-supplied client override, and limits products and inventory operations appropriately.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `7ae60af7-80db-5e3e-b2e4-d9da264dcd8c`: Security: 2 findings in materialCatalogActions.ts

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4184** · merge `1194d0d134e0` · review card `38534061-2631-520c-bf8b-208fbcd61ec3`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (2)
1. **authz** · high — `packages/projects/src/actions/materialCatalogActions.ts:185-185` (`addProjectMaterial`)
   - Check: Project material actions bypass record-level project authorization
   - Fingerprint: `packages/projects/src/actions/materialCatalogActions.ts#addProjectMaterial`

   **Evidence**
   A bundle-restricted MSP user can possess coarse project:update while being denied a particular project. addProjectMaterial checks only that coarse permission at packages/projects/src/actions/materialCatalogActions.ts:185-194 before inserting material and consuming inventory. listProjectMaterials, getProjectMaterialBillingOptions, updateProjectMaterial and deleteProjectMaterial likewise omit the kernel decision at :91-120, :146-156 and :209-255; update/delete do not even resolve the owning project before mutation. The repository's authorization helper explicitly states that coarse project permissions do not authorize a specific record and that every action accepting projectId must run the kernel (packages/projects/src/lib/projectReadAuthorization.ts:1-10,153-160). These actions are live server actions imported by packages/projects/src/components/ProjectMaterialsDrawer.tsx:21-30. An attacker who knows a hidden project or material UUID can therefore list its financial material data, add charges and consume stock, edit billing routing, or delete a material and restore stock. This project action file was unchanged by the merged PR; the investigation found the ticket pattern still present on the parallel project path. Risk check returned accepted:[] and sameFile:[].

   **Suggested fix**
   Create a shared project-record authorization façade analogous to authorizeTicketRecordAccess. Within the same transaction, resolve the project and run the kernel with read or update before material work; for update/delete by material ID, tenant-scope the material lookup, resolve its actual project_id, authorize that project, and only then mutate. Route billing-option reads and all project material commands through the same façade.
2. **secrets** · high — `packages/projects/src/actions/materialCatalogActions.ts:123-123` (`searchServiceCatalogForPicker`)
   - Check: Parallel catalog server actions still expose internal cost and stock data to any authenticated tenant user
   - Fingerprint: `packages/projects/src/actions/materialCatalogActions.ts#searchServiceCatalogForPicker`

   **Evidence**
   withAuth supplies authentication and tenant context but no resource authorization (packages/auth/src/lib/withAuth.ts:151-177). The project material picker ignores _user and returns internal cost, cost currency, reorder point and stock totals without any permission check at packages/projects/src/actions/materialCatalogActions.ts:123-143 and packages/inventory/src/lib/materials.ts:590-669. Three additional client-reachable getServices actions likewise ignore the user and select sc.*: packages/projects/src/actions/serviceCatalogActions.ts:23-42, packages/integrations/src/actions/serviceCatalogActions.ts:25-55, and packages/scheduling/src/actions/serviceCatalogActions.ts:15-35. IService confirms that this projection includes cost and cost_currency at packages/types/src/interfaces/billing.interfaces.ts:629-650. Consequently any authenticated tenant user, including a client principal or an MSP user without service/inventory access, can enumerate internal costs; the material picker additionally reveals inventory levels. These files were not changed by the merged PR; they are parallel instances of the catalog defect the PR fixed only in the ticket action. Risk checks for the primary and all three duplicate getServices fingerprints returned accepted:[] and sameFile:[].

   **Suggested fix**
   Replace the duplicate catalog readers with one shared authorized catalog query. Material pickers must require an MSP principal plus service:read and inventory:read, matching the fixed ticket action. Generic service selectors must require service:read and use an explicit non-cost projection; expose cost or inventory fields only through a stronger permission-checked projection.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `1f73536c-23a0-5b00-8849-4e17f59973c5`: Security: authz in searchServiceCatalogForPicker

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4232** · merge `8a0e157d73a2` · review card `d8f371e2-d6cf-53ef-bee2-16fc7b3a8351`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **authz** · high — `packages/billing/src/actions/serviceActions.ts:218-218` (`searchServiceCatalogForPicker`)
   - Check: Catalog picker returns confidential product costs without the required catalog permission
   - Fingerprint: `packages/billing/src/actions/serviceActions.ts#searchServiceCatalogForPicker`

   **Evidence**
   searchServiceCatalogForPicker is guarded only by withAuth and performs no permission check (packages/billing/src/actions/serviceActions.ts:218-223), then unconditionally selects and returns sc.cost and sc.cost_currency (packages/billing/src/actions/serviceActions.ts:267-309). withAuth establishes only an authenticated tenant session (packages/auth/src/lib/withAuth.ts:151-177). Therefore an authenticated internal user lacking service:update can call this exported server action—directly or through a ticket/project material picker—and read every product's acquisition cost from the response. The code's own companion action documents that cost is internal data visible only to service:update holders and nulls it otherwise (packages/billing/src/actions/serviceActions.ts:349-400), establishing the violated policy. PR 4232 modified this action to add tax_rate_id but did not introduce the pre-existing unconditional cost disclosure. The required risk check returned no accepted or same-file entries.

   **Suggested fix**
   Use a permission-aware catalog projection shared by picker actions. Check service:update before selecting or returning cost and cost_currency, and omit those columns entirely for unauthorized callers; resolve any cost snapshot needed for quote persistence within the trusted model instead of sending it to the browser.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.

---

## Source card `24604260-1a09-56d8-9cc3-a53d52075223`: Security: authz in getServices

**From the security review of https://github.com/Nine-Minds/alga-psa/pull/4306** · merge `019480c6d905` · review card `0ff7da1b-fee1-50c0-bece-4908e3a1ce5f`

> An agent investigated the merged diff and the threads it suggested. Its findings are judgments with evidence, not proofs.

### Findings (1)
1. **authz** · high — `packages/projects/src/actions/serviceCatalogActions.ts:23-23` (`getServices`)
   - Check: Project task form exposes service costs without service-catalog permission
   - Fingerprint: `packages/projects/src/actions/serviceCatalogActions.ts#getServices`

   **Evidence**
   This is an existing vulnerability found elsewhere, not introduced by the merged PR. getServices ignores its authenticated user and performs no service:read check (packages/projects/src/actions/serviceCatalogActions.ts:23-30), then returns sc.* from service_catalog (lines 35-42). Those rows contain default_rate and cost/cost_currency (packages/types/src/interfaces/billing.interfaces.ts:629-643), while service:read is a separately granted permission. The client-side project TaskForm imports this action and automatically calls it when loading task data (packages/projects/src/components/TaskForm.tsx:13,459-461), so a project technician without service-catalog authority receives commercial rates and costs in the response. The required risk check returned no accepted risk for this fingerprint.

   **Suggested fix**
   Route all catalog reads through one authorization-aware catalog service. Enforce service:read for full records and expose a separate operational-choice projection containing only the fields needed by project and time-entry pickers; cost and pricing fields must remain server-side unless the caller has their dedicated permission.
### How to work this card
1. Confirm the finding by reading the code at each fingerprint (on main, at or after the merge commit). Trace the data flow the evidence describes.
2. If it is real, fix it and add a regression test that fails without the fix.
3. If it is not, do not change code: record why on this card (a fact citing file:line) and put it to the captain.
4. During Prepare Human Review, demonstrate each finding's resolution with the relevant runtime/regression-test evidence, or its refutation with pinned code evidence. Disclose anything not established so the captain can judge it.

Acceptance: the human review guide accounts for every finding above: fixed with a behavioral regression test, or refuted with concrete code evidence. The captain reviews that evidence and approves the card; no separate AI verification is required.
