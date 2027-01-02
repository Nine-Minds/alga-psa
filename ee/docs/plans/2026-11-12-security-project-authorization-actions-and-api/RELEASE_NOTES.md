# Release note: project access applies to each project

**What changes for you**
- **Editing a project you can view but not edit** (its phases, tasks or checklists) is refused, in the app and through
  connected apps. Your access rules have to allow editing that project. The same applies to handing a project assigned
  to you to another manager if your rules only cover your own projects.
- **Task tags and project tags** need Project: Read to see and Project: Update to change, for that project. Deleting a
  tag everywhere needs this on every project that uses it.
- **Shared project and task status lists** need Project: Update to change. Changing a status that several projects use,
  from one project, needs edit access to all of them.
- **Dispatch and schedule details** need Project: Read and access to the project. A technician booked on a task without
  that access sees only its name, project, client, dates and status. **My Activities** shows the same basic
  details for it.
- **Creating a project** is refused if you fill in a field your rules hide from you. The access rule has to change.
- **Winning a deal with a project template** needs Project: Create, access to the client and no hidden fields filled in.
- **Materials through connected apps** need Project: Update on that project. Adding or removing them from billing
  screens also needs access to view the project.
- **Deleting** a task, phase or project can be refused when its checklist is hidden from you, or when it is linked to a
  project you cannot edit. The access rule has to change.

Where an access rule causes a refusal, granting a permission alone does not restore the action.
