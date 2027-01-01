import { it, expect } from 'vitest';
import { projectStatusesHidden } from './projectFieldMask';
it('hides statuses for a whole status table or the mapping, not for one status column', () => {
  expect(projectStatusesHidden(['statuses.is_closed'])).toBe(false);
  expect(projectStatusesHidden(['standard_statuses.is_closed'])).toBe(false);
  expect(projectStatusesHidden(['project_status_mappings.custom_name'])).toBe(true);
  expect(projectStatusesHidden(['project_status_mappings.mapping_id'])).toBe(true);
  expect(projectStatusesHidden(['statuses'])).toBe(true);
  expect(projectStatusesHidden(['statuses.*'])).toBe(true);
  expect(projectStatusesHidden(['fields.statuses'])).toBe(true);
  expect(projectStatusesHidden(['*'])).toBe(true);
  expect(projectStatusesHidden(['project_tasks.project_status_mapping_id'])).toBe(true);
  expect(projectStatusesHidden(['project_phases.wbs_code'])).toBe(false);
});
