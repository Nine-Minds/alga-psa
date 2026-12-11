/** @vitest-environment jsdom */
import React from 'react';
import { cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ProjectDataSourceProvider, useProjectDataSource } from '../../context/ProjectDataSourceContext';
import { nativeProjectDataSource } from '../../lib/nativeProjectDataSource';
import { MspProjectDataSourceProvider, MSP_PROJECT_DATA_SOURCE } from '../../../../msp-composition/src/projects/MspProjectDataSourceProvider';
vi.mock('@alga-psa/documents/actions/taskDescriptionUploadActions', () => ({
  uploadTaskDescriptionImage: vi.fn(), discardTaskDescriptionImages: vi.fn(), getTaskDescriptionUploadStatus: vi.fn(),
}));
vi.mock('../../../../msp-composition/src/projects/composedClipboardActions', () => ({ uploadProjectTaskCommentDocument: vi.fn() }));
afterEach(cleanup);
let observed: ReturnType<typeof useProjectDataSource>;
function Probe() { observed = useProjectDataSource(); return null; }

describe('MSP task description upload composition', () => {
  it('supplies description and separate comment upload adapters to native task entry points', () => {
    render(<MspProjectDataSourceProvider><Probe /></MspProjectDataSourceProvider>);
    expect(observed).toBe(MSP_PROJECT_DATA_SOURCE);
    expect(observed.descriptionUploads?.upload).toBeTypeOf('function');
    expect(observed.uploadTaskCommentDocument).toBeTypeOf('function');
    expect(observed.descriptionUploads?.upload).not.toBe(observed.uploadTaskCommentDocument);
  });
  it('preserves explicitly restricted sources without adding an upload capability', () => {
    const restricted = { ...nativeProjectDataSource, screen: { ...nativeProjectDataSource.screen, readOnly: true }, descriptionUploads: undefined };
    render(<ProjectDataSourceProvider dataSource={restricted}><MspProjectDataSourceProvider><Probe /></MspProjectDataSourceProvider></ProjectDataSourceProvider>);
    expect(observed).toBe(restricted);
    expect(observed.descriptionUploads).toBeUndefined();
  });
});
