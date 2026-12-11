import { describe, expect, it } from 'vitest';
import { projectClientPresentation } from './projectClientPresentation';

describe('project client presentation', () => {
  it('shows no client for a masked project even when the client id and a logo are present', () => {
    expect(projectClientPresentation({ project_id: 'p1', client_id: 'client-1', client_name: null, client_logo_url: '/real-logo.png' } as any)).toBeNull();
  });

  it('keeps authorized unredacted client metadata from the row', () => {
    expect(projectClientPresentation({ project_id: 'p1', client_id: 'client-1', client_name: 'Real client', client_logo_url: '/real-logo.png' } as any))
      .toEqual({ client_id: 'client-1', client_name: 'Real client', logoUrl: '/real-logo.png' });
  });
});
