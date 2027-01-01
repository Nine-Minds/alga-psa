import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

function readTicketCompositionSource(): string {
  // Resolve from this file, not cwd, so the suite passes under both the package
  // and the server vitest configs.
  return fs.readFileSync(path.resolve(__dirname, '../MspTicketDetailsContainerClient.tsx'), 'utf8');
}

describe('MspTicketDetailsContainerClient static contracts', () => {
  it('composes description uploads for both ticket task entry points', () => {
    const source = readTicketCompositionSource();
    const provider = source.slice(source.indexOf('<MspProjectDataSourceProvider>'), source.indexOf('</MspProjectDataSourceProvider>'));
    expect(provider).toContain('<TicketLinkedTasksBadge');
    expect(provider).toContain('<CreateTaskFromTicketDialog');
  });

  it('keeps AlgaDesk project-task integrations disabled in component composition', () => {
    const source = readTicketCompositionSource();

    expect(source).toContain('renderCreateProjectTask={isAlgaDeskMode ? undefined : renderCreateProjectTask}');
    expect(source).not.toContain('renderInterval');
    expect(source).toContain('disableAgentSchedule={isAlgaDeskMode}');
  });

  it('keeps AlgaDesk attachment restrictions wired in component composition', () => {
    const source = readTicketCompositionSource();

    expect(source).toContain('disableAttachmentFolderSelection={isAlgaDeskMode}');
    expect(source).toContain('disableAttachmentSharing={isAlgaDeskMode}');
    expect(source).toContain('disableAttachmentLinking={isAlgaDeskMode}');
  });

  it('builds the associated-assets panel from the live ticket client, hidden in AlgaDesk', () => {
    const source = readTicketCompositionSource();

    expect(source).toContain('renderAssociatedAssets={isAlgaDeskMode ? undefined : renderAssociatedAssets}');
    expect(source).toContain('initialAssets={associatedAssetsStream}');
    expect(source).toContain('id="ticket-details-associated-assets"');
    expect(source).toContain('entityType="ticket"');
    expect(source).toContain("from './TicketAssociatedAssets'");
  });
});
