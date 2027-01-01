'use client';

import React from 'react';
import { Button } from '@alga-psa/ui/components/Button';
import type { IDocument } from '@alga-psa/types';
import { formatBytes, formatDate } from '@alga-psa/core/formatters';
import { FileIcon, Download, Trash2, Share2, Link2 } from 'lucide-react';
import { Checkbox } from '@alga-psa/ui/components/Checkbox';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@alga-psa/ui/components/Table';
import { Badge } from '@alga-psa/ui/components/Badge';
import { useRangeSelection } from '@alga-psa/ui/hooks';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import VisibilityToggle from './VisibilityToggle';

interface DocumentListViewProps {
  documents: IDocument[];
  selectedDocuments: Set<string>;
  onSelectionChange: (selected: Set<string>) => void;
  onDelete?: (document: IDocument) => void;
  onClick?: (document: IDocument) => void;
  showVisibilityControls?: boolean;
  onToggleVisibility?: (document: IDocument, nextValue: boolean) => void | Promise<void>;
  visibilityUpdatingIds?: Set<string>;
  showShareControls?: boolean;
  onShare?: (document: IDocument) => void;
  documentsWithShareLinks?: Set<string>;
}

export default function DocumentListView({
  documents,
  selectedDocuments,
  onSelectionChange,
  onDelete,
  onClick,
  showVisibilityControls = false,
  onToggleVisibility,
  visibilityUpdatingIds,
  showShareControls = false,
  onShare,
  documentsWithShareLinks
}: DocumentListViewProps) {
  const { t } = useTranslation('common');
  const rangeSelect = useRangeSelection<IDocument>({
    items: documents,
    getId: (document) => document.document_id,
    selectedIds: selectedDocuments,
    onSelectedIdsChange: onSelectionChange,
  });

  function toggleSelectAll() {
    if (selectedDocuments.size === documents.length) {
      onSelectionChange(new Set());
    } else {
      onSelectionChange(new Set(documents.map(d => d.document_id)));
    }
  }

  return (
    // Contained, so that a long file name makes the table scroll here and not the page wider.
    <div className="border border-gray-200 dark:border-[rgb(var(--color-border-200))] rounded-lg overflow-x-auto [contain:inline-size]">
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead className="w-12">
              <Checkbox
                id="document-select-all"
                checked={selectedDocuments.size === documents.length && documents.length > 0}
                onChange={toggleSelectAll}
              />
            </TableHead>
            <TableHead>
              {t('documents.list.name', 'Name')}
            </TableHead>
            <TableHead>
              {t('documents.list.folder', 'Folder')}
            </TableHead>
            <TableHead>
              {t('documents.list.size', 'Size')}
            </TableHead>
            <TableHead>
              {t('documents.list.modified', 'Modified')}
            </TableHead>
            {showVisibilityControls && (
              <TableHead>
                {t('documents.list.visibility', 'Visibility')}
              </TableHead>
            )}
            <TableHead className="w-24">
              {t('documents.list.actions', 'Actions')}
            </TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {documents.map((doc) => (
            <TableRow
              key={doc.document_id}
              className="cursor-pointer"
              onClick={() => onClick?.(doc)}
            >
              <TableCell onClick={(e) => e.stopPropagation()}>
                <Checkbox
                  id={`document-checkbox-${doc.document_id}`}
                  checked={rangeSelect.isSelected(doc.document_id)}
                  onClick={(event: React.MouseEvent<HTMLInputElement>) => {
                    event.stopPropagation();
                    const isChecked = rangeSelect.isSelected(doc.document_id);
                    rangeSelect.handleSelect(doc.document_id, {
                      shiftKey: event.shiftKey,
                      selected: !isChecked,
                    });
                  }}
                  onChange={() => { /* controlled via onClick for shift-range support */ }}
                />
              </TableCell>
              <TableCell>
                <div className="flex items-center gap-toolbar">
                  {doc.thumbnail_file_id ? (
                    <img
                      src={`/api/documents/${doc.document_id}/thumbnail`}
                      alt={doc.document_name}
                      className="w-control h-control object-cover rounded border border-gray-200 dark:border-[rgb(var(--color-border-200))]"
                      onError={(e) => {
                        // Fallback to icon if thumbnail fails to load
                        e.currentTarget.style.display = 'none';
                        e.currentTarget.nextElementSibling?.classList.remove('hidden');
                      }}
                    />
                  ) : null}
                  <FileIcon className={`w-4 h-4 text-gray-400 ${doc.thumbnail_file_id ? 'hidden' : ''}`} />
                  <span className="text-sm font-medium">{doc.document_name}</span>
                  {documentsWithShareLinks?.has(doc.document_id) && (
                    <span title={t('documents.hasShareLinks', 'Has active share links')}>
                      <Link2 className="w-3 h-3 text-blue-500" />
                    </span>
                  )}
                </div>
              </TableCell>
              <TableCell className="text-muted-foreground">
                {doc.folder_path || '/'}
              </TableCell>
              <TableCell className="text-muted-foreground">
                {doc.file_size ? formatBytes(doc.file_size) : '-'}
              </TableCell>
              <TableCell className="text-muted-foreground">
                {doc.updated_at ? formatDate(doc.updated_at) : '-'}
              </TableCell>
              {showVisibilityControls && (
                <TableCell onClick={(e) => e.stopPropagation()}>
                  <div className="flex items-center gap-toolbar">
                    <Badge
                      className={`border-transparent ${
                        doc.is_client_visible && doc.comment_attachment_is_public !== false
                          ? 'bg-green-100 text-green-700 dark:bg-green-900/40 dark:text-green-300'
                          : 'bg-gray-100 text-gray-700 dark:bg-[rgb(var(--color-border-100))] dark:text-[rgb(var(--color-text-600))]'
                      }`}
                    >
                      {doc.is_client_visible && doc.comment_attachment_is_public !== false
                        ? t('documents.visibility.clientVisible', 'Client visible')
                        : t('documents.visibility.internalOnly', 'Internal')}
                    </Badge>
                    {onToggleVisibility && (
                      <VisibilityToggle
                        id={`document-visibility-${doc.document_id}`}
                        isClientVisible={Boolean(doc.is_client_visible && doc.comment_attachment_is_public !== false)}
                        onToggle={(nextValue) => {
                          void onToggleVisibility(doc, nextValue);
                        }}
                        disabled={doc.comment_attachment_is_public === false || visibilityUpdatingIds?.has(doc.document_id)}
                      />
                    )}
                  </div>
                </TableCell>
              )}
              <TableCell onClick={(e) => e.stopPropagation()}>
                <div className="flex items-center gap-toolbar">
                  <Button
                    id={`document-download-${doc.document_id}`}
                    variant="ghost"
                    size="icon-xs"
                    title={t('documents.download', 'Download')}
                  >
                    <Download className="w-4 h-4 text-gray-500" />
                  </Button>
                  {showShareControls && onShare && (
                    <Button
                      id={`document-share-${doc.document_id}`}
                      variant="ghost"
                      size="icon-xs"
                      onClick={() => onShare(doc)}
                      title={t('documents.share', 'Share')}
                    >
                      <Share2 className="w-4 h-4 text-blue-500" />
                    </Button>
                  )}
                  {onDelete && (
                    <Button
                      id={`document-delete-${doc.document_id}`}
                      variant="ghost"
                      size="icon-xs"
                      onClick={() => onDelete(doc)}
                      title={t('documents.delete', 'Delete')}
                    >
                      <Trash2 className="w-4 h-4 text-red-600" />
                    </Button>
                  )}
                </div>
              </TableCell>
            </TableRow>
          ))}
          {documents.length === 0 && (
            <TableRow>
              <TableCell colSpan={showVisibilityControls ? 7 : 6} className="h-24 text-center text-muted-foreground">
                {t('documents.empty.default', 'No documents found')}
              </TableCell>
            </TableRow>
          )}
        </TableBody>
      </Table>
    </div>
  );
}
