import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

describe('project access release note', () => {
  const note = readFileSync(resolve(
    __dirname,
    '../../../../ee/docs/plans/2026-11-12-security-project-authorization-actions-and-api/RELEASE_NOTES.md',
  ), 'utf8');

  it.each([
    'Task tags and project tags', 'Shared project and task status lists', 'Dispatch and schedule details',
    'Creating a project', 'Winning a deal with a project template', 'Materials through connected apps',
  ])('names the change to %s', edit => {
    expect(note).toContain(edit);
  });
});
