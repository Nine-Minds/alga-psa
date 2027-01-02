import { describe, expect, it } from 'vitest';
import { toTaskLinkChips } from './taskLinkChips';

const link = (link_id: string, relationship: 'origin' | 'mirror' | 'reference', entity_type: 'project_task' | 'project_task_comment' = 'project_task') => ({
  link_id, relationship, entity_type, system: 'jira', external_id: link_id, realm: null, title: null, external_status: null,
  display: { label: 'Jira', icon: 'Kanban', href: null, realmLabel: null }, actor: { handle: 'alice' },
});

describe('toTaskLinkChips', () => {
  it('keeps what the task is elsewhere, its origin first, and nothing a card does not show', () => {
    const chips = toTaskLinkChips([
      link('mirror-1', 'mirror'), link('reference', 'reference'), link('comment', 'origin', 'project_task_comment'),
      link('mirror-2', 'mirror'), link('origin', 'origin'),
    ]);
    expect(chips.map((chip) => chip.link_id)).toEqual(['origin', 'mirror-1', 'mirror-2']);
    expect(chips[0]).toEqual({
      link_id: 'origin', system: 'jira', external_id: 'origin', realm: null, title: null, external_status: null,
      display: { label: 'Jira', icon: 'Kanban', href: null },
    });
  });
});
