/**
 * @vitest-environment jsdom
 */
import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { IDocument } from '@alga-psa/types';
import Documents from './Documents.tsx';
import { getDocumentsByEntity } from '../actions/documentActions';
import { preCheckDeletion } from '@alga-psa/auth/lib/preCheckDeletion';
import { getProductImage, setProductImage } from '../actions/productImageActions';

vi.mock('next-auth/react', () => ({ useSession: () => ({ data: null, status: 'unauthenticated' }) }));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn(), replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock('@alga-psa/ui/lib/i18n/client', () => {
  const t = (key: string, options?: Record<string, any> | string) =>
    typeof options === 'string' ? options : (options?.defaultValue ?? key);
  return {
    useTranslation: () => ({ t }),
    useFormatters: () => ({ formatDate: String, formatNumber: String }),
  };
});
vi.mock('@alga-psa/user-composition/hooks', () => ({ useUserPreference: () => ({ value: 'grid', setValue: vi.fn() }) }));
vi.mock('@alga-psa/users/actions', () => ({
  getCurrentUser: vi.fn().mockResolvedValue({ user_id: 'user-1', tenant: 'tenant-1', user_type: 'internal' }),
  searchUsersForMentions: vi.fn(),
}));
vi.mock('@alga-psa/auth/lib/preCheckDeletion', () => ({ preCheckDeletion: vi.fn() }));
vi.mock('../actions/documentActions', () => ({
  getDocumentsByEntity: vi.fn(), getDocumentsByFolder: vi.fn(), moveDocumentsToFolder: vi.fn(), createFolder: vi.fn(),
  deleteDocument: vi.fn(), removeDocumentAssociations: vi.fn(), toggleDocumentVisibility: vi.fn(), updateDocument: vi.fn(),
  ensureEntityFolders: vi.fn().mockResolvedValue([]), getDocumentPreview: vi.fn().mockResolvedValue(null),
}));
vi.mock('../actions/productImageActions', () => ({ getProductImage: vi.fn(), setProductImage: vi.fn() }));
vi.mock('../actions/documentBlockContentActions', () => ({ getBlockContent: vi.fn(), updateBlockContent: vi.fn(), createBlockDocument: vi.fn() }));
vi.mock('../actions/collaborativeEditingActions', () => ({ syncCollabSnapshot: vi.fn() }));
vi.mock('./CollaborativeEditor', () => ({ CollaborativeEditor: () => null }));
vi.mock('./DocumentEditor', () => ({ DocumentEditor: () => null }));
vi.mock('./DocumentViewer', () => ({ DocumentViewer: () => null }));
vi.mock('@alga-psa/ui/editor', () => ({ TextEditor: () => null }));
vi.mock('./ShareLinkDialog', () => ({ default: () => null }));
vi.mock('./DocumentUpload', () => ({
  default: ({ onAllUploadsComplete }: any) => (
    <button id="finish-upload" onClick={() => onAllUploadsComplete({ succeeded: 1, failed: 0 })} />
  ),
}));
vi.mock('./DocumentSelector', () => ({ default: () => null }));
vi.mock('./FolderSelectorModal', () => ({ default: () => null }));

const file = (id: string, mime: string, thumbnail = true): IDocument => ({
  tenant: 'tenant-1', document_id: id, document_name: id, type_id: null, user_id: 'user-1', order_number: 0,
  created_by: 'user-1', file_id: `file-${id}`, mime_type: mime, is_client_visible: false,
  ...(thumbnail ? { thumbnail_file_id: `t-${id}`, preview_file_id: `p-${id}` } : { preview_generated_at: new Date() }),
} as IDocument);

const documents = [
  file('first', 'image/png'), file('second', 'image/jpeg'), file('datasheet', 'application/pdf'), file('phone', 'image/heic', false),
];
const useButton = (id: string) => document.getElementById(`use-as-product-image-${id}-button`);
const renderFor = (entityType: 'product' | 'asset') =>
  render(<Documents id="d" documents={documents} userId="user-1" entityId="e-1" entityType={entityType} />);

describe('Documents on a product', () => {
  beforeEach(() => {
    window.IntersectionObserver ??= class { observe() {} unobserve() {} disconnect() {} } as never;
    vi.mocked(getProductImage).mockReset().mockResolvedValue({ documentId: 'first', isMarked: false, canUpdate: true });
    vi.mocked(setProductImage).mockReset().mockResolvedValue({ success: true });
  });
  afterEach(cleanup);

  it('offers only readable images as the picture, and has no visibility switch or share link', async () => {
    renderFor('product');
    await waitFor(() => expect(useButton('second')).not.toBeNull());

    expect(useButton('first')).not.toBeNull();
    expect(useButton('datasheet')).toBeNull();
    expect(useButton('phone')).toBeNull();
    expect(screen.getAllByText('Product image')).toHaveLength(1);
    expect(document.querySelector('[id^="document-card-visibility-"]')).toBeNull();
    expect(document.querySelector('[id^="share-document-"]')).toBeNull();

    vi.mocked(getProductImage).mockResolvedValue({ documentId: 'second', isMarked: true, canUpdate: true });
    fireEvent.click(useButton('second')!);
    await waitFor(() => expect(useButton('second')).toBeNull());
    expect(setProductImage).toHaveBeenCalledWith('e-1', 'second');
  });

  it('says before a delete that quotes keep the picture, for images only', async () => {
    vi.mocked(preCheckDeletion).mockResolvedValue({ canDelete: true, dependencies: [], alternatives: [] } as never);
    renderFor('product');
    await waitFor(() => expect(useButton('second')).not.toBeNull());
    const openDelete = (id: string) => fireEvent.click(document.getElementById(`delete-document-${id}-button`)!);

    openDelete('datasheet');
    await screen.findByText(/Are you sure you want to delete/);
    expect(screen.queryByText(/keep showing it/)).toBeNull();
    fireEvent.click(document.querySelector('[id$="-cancel"]')!);

    openDelete('second');
    await screen.findByText(/Quotes that already use this picture keep showing it/);
  });

  it('is read-only for a user who may not change the product', async () => {
    vi.mocked(getProductImage).mockResolvedValue({ documentId: 'first', isMarked: true, canUpdate: false });
    renderFor('product');
    await screen.findByText('Product image');
    expect(useButton('second')).toBeNull();
    expect(document.getElementById('d-upload-btn')).toBeNull();
    expect(document.querySelector('[id^="disassociate-document-"]')).toBeNull();
  });

  it('still lists every file, without a pager, after an upload', async () => {
    const many = Array.from({ length: 20 }, (_, i) => file(`photo-${i}`, 'image/png'));
    vi.mocked(getDocumentsByEntity).mockImplementation(async (_id, _type, _filters, page = 1, limit = 15) => ({
      documents: many.slice((page - 1) * limit, page * limit), totalCount: many.length, currentPage: page,
      totalPages: Math.ceil(many.length / limit),
    }) as never);
    renderFor('product');
    const clickWhenShown = (id: string) => waitFor(() => {
      const button = document.getElementById(id);
      expect(button).not.toBeNull();
      fireEvent.click(button!);
    });
    await clickWhenShown('d-upload-btn');
    await clickWhenShown('finish-upload');
    await waitFor(() => expect(useButton('photo-19')).not.toBeNull());
    expect(document.querySelectorAll('[id^="use-as-product-image-"]')).toHaveLength(20);
    expect(document.querySelector('[id*="pagination"]')).toBeNull();
  });

  it('leaves other entities as they were', async () => {
    renderFor('asset');
    expect(document.querySelectorAll('[id^="document-card-visibility-"]').length).toBeGreaterThan(0);
    expect(document.querySelectorAll('[id^="share-document-"]').length).toBeGreaterThan(0);
    expect(useButton('first')).toBeNull();
    expect(getProductImage).not.toHaveBeenCalled();
  });
});
