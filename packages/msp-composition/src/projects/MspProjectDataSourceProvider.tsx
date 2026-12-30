'use client';

import React from 'react';
import { ProjectDataSourceProvider, useProjectDataSource } from '@alga-psa/projects/context/ProjectDataSourceContext';
import { nativeProjectDataSource } from '@alga-psa/projects/lib/nativeProjectDataSource';
import { uploadTaskDescriptionImage, discardTaskDescriptionImages, getTaskDescriptionUploadStatus } from '@alga-psa/documents/actions/taskDescriptionUploadActions';
import { uploadProjectTaskCommentDocument } from './composedClipboardActions';

export const MSP_PROJECT_DATA_SOURCE = Object.freeze({
  ...nativeProjectDataSource,
  uploadTaskCommentDocument: uploadProjectTaskCommentDocument,
  descriptionUploads: {
    upload: uploadTaskDescriptionImage,
    discard: discardTaskDescriptionImages,
    status: getTaskDescriptionUploadStatus,
  },
});

/** Supply native composition without widening an explicitly restricted source. */
export function MspProjectDataSourceProvider({ children }: { children: React.ReactNode }) {
  const source = useProjectDataSource();
  return <ProjectDataSourceProvider dataSource={source === nativeProjectDataSource ? MSP_PROJECT_DATA_SOURCE : source}>
    {children}
  </ProjectDataSourceProvider>;
}
