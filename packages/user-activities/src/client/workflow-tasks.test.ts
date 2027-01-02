import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { getWorkflowTaskCrossFeatureMembers } from './workflow-tasks';

describe('CE workflow-tasks stub', () => {
  it('returns an inert empty object with no EE workflow members', () => {
    const members = getWorkflowTaskCrossFeatureMembers();
    expect(members).toEqual({});
    expect(members.renderWorkflowTaskForm).toBeUndefined();
    expect(members.getTaskDetails).toBeUndefined();
    expect(members.claimTask).toBeUndefined();
    expect(members.unclaimTask).toBeUndefined();
    expect(members.completeTask).toBeUndefined();
    expect(members.dismissTask).toBeUndefined();
    expect(members.hideTask).toBeUndefined();
    expect(members.unhideTask).toBeUndefined();
  });

  it('never imports @alga-psa/workflows so CE builds cannot pull EE workflow code', () => {
    const source = readFileSync(resolve(__dirname, 'workflow-tasks.tsx'), 'utf8');
    expect(source).not.toMatch(/from\s+['"]@alga-psa\/workflows/);
    expect(source).not.toMatch(/import\s*\(\s*['"]@alga-psa\/workflows/);
  });
});
