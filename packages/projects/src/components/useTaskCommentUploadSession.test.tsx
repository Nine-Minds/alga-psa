/** @vitest-environment jsdom */
import React from 'react';
import { renderHook } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { useTaskCommentUploadSession } from './useTaskCommentUploadSession';
import { ProjectDataSourceProvider } from '../context/ProjectDataSourceContext';
import { nativeProjectDataSource } from '../lib/nativeProjectDataSource';

vi.mock('../actions/projectTaskCommentAttachmentDraftActions', () => ({ discardProjectTaskCommentAttachmentDrafts: vi.fn() }));
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: (namespace: string) => ({
    t: (key: string, options?: { limit?: number }) => `${namespace}:${key}:${options?.limit}`,
  }),
}));

it('translates the message for an image over the upload limit', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  const upload = vi.fn();
  const source = { ...nativeProjectDataSource, uploadTaskCommentDocument: upload };
  const { result } = renderHook(() => useTaskCommentUploadSession('TaskComment', 'task-1', 'user-1', vi.fn()), {
    wrapper: ({ children }) => <ProjectDataSourceProvider dataSource={source}>{children}</ProjectDataSourceProvider>,
  });
  const file = new File(['image'], 'big.png', { type: 'image/png' });
  Object.defineProperty(file, 'size', { value: 11 * 1024 * 1024 });

  await expect(result.current.uploadFile(file)).rejects.toThrow('features/tickets:quickAdd.clipboardImageTooLarge:10');
  expect(upload).not.toHaveBeenCalled();
});
