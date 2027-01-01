import type { StagingContainerView, StagingLineView } from '@alga-psa/inventory/lib';
import { projectFamilyRow } from './projectFamilyProjection';
import { projectAuthorizedRecord } from './projectReadProjection';

/**
 * What the project read decision hides, applied to staging lines and boxes. Both join task fields, and a box
 * also joins its project's number, name and client. A line's own `description` and `status` describe the staged
 * item, not the project or task, so they stay.
 */
function stagedItem<T extends { description?: string | null; status?: string }>(item: T, redactedFields: readonly string[]): T {
  const own = item.status === undefined ? { description: item.description } : { description: item.description, status: item.status };
  return { ...projectFamilyRow('task', item, redactedFields), ...own };
}

/** Whether the project decision leaves `project_number` visible; uses the same projection as the boxes. */
function isProjectNumberVisible(redactedFields: readonly string[]): boolean {
  const project = projectAuthorizedRecord(
    { project_number: 'visible' },
    { allowed: true, redactedFields: [...redactedFields] },
  );
  return Boolean(project?.project_number);
}

export function projectStagingLines(lines: StagingLineView[], redactedFields: readonly string[]): StagingLineView[] {
  if (redactedFields.length === 0) return lines;
  const numberVisible = isProjectNumberVisible(redactedFields);
  return lines.map((line) => {
    const item = stagedItem(line, redactedFields);
    // The custody box identifier (PRJ-xxxx-Bnn) embeds the project number.
    return numberVisible ? item : { ...item, custody_bin: null };
  });
}

export function projectStagingBoxes(boxes: StagingContainerView[], redactedFields: readonly string[]): StagingContainerView[] {
  if (redactedFields.length === 0) return boxes;
  return boxes.map((box) => {
    const { project_number, project_name, client_id, client_name, ...rest } = box;
    const project = projectAuthorizedRecord(
      { project_id: box.project_id, project_number, project_name, client_id, client_name },
      { allowed: true, redactedFields: [...redactedFields] },
    );
    if (!project) throw new Error('Permission denied: Cannot read project');
    return {
      ...projectFamilyRow('task', rest, redactedFields),
      ...project,
      status: box.status,
      // The identifier embeds the project number.
      identifier: project.project_number ? box.identifier : String(box.sequence),
      members: box.members.map((member) => stagedItem(member, redactedFields)),
    };
  });
}
