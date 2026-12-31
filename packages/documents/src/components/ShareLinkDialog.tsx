'use client';

import React, { useState, useEffect, useCallback } from 'react';
import { Button } from '@alga-psa/ui/components/Button';
import { NumericInput } from '@alga-psa/ui/components/NumericInput';
import { CreateButton } from '@alga-psa/ui/components/CreateButton';
import { Input } from '@alga-psa/ui/components/Input';
import { Label } from '@alga-psa/ui/components/Label';
import { Switch } from '@alga-psa/ui/components/Switch';
import { DateTimePicker } from '@alga-psa/ui/components/DateTimePicker';
import { Badge } from '@alga-psa/ui/components/Badge';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
} from '@alga-psa/ui/components/Dialog';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import {
  Copy,
  Link2,
  Lock,
  Globe,
  Users,
  Trash2,
  ExternalLink,
  Check,
} from 'lucide-react';
import { toast } from 'react-hot-toast';
import { handleError } from '@alga-psa/ui/lib/errorHandling';
import { useFormatters, useTranslation } from '@alga-psa/ui/lib/i18n/client';
import {
  createShareLink,
  getShareLinksForDocument,
  revokeShareLink,
  IDocumentShareLink,
  ICreateShareLinkInput,
  ShareType,
} from '@alga-psa/documents/actions';
import { getShareUrl } from '../lib/documentUtils';

const DEFAULT_MAX_DOWNLOADS = 10;

interface ShareLinkDialogProps {
  isOpen: boolean;
  onClose: () => void;
  documentId: string;
  documentName: string;
}

export default function ShareLinkDialog({
  isOpen,
  onClose,
  documentId,
  documentName,
}: ShareLinkDialogProps) {
  const { t } = useTranslation('features/documents');
  const { t: tCommon } = useTranslation('common');
  const { formatDate } = useFormatters();
  const shareTypeOptions = [
    { value: 'public', label: t('shareLinks.types.public', { defaultValue: 'Public' }) },
    { value: 'password', label: t('shareLinks.types.passwordProtected', { defaultValue: 'Password protected' }) },
    { value: 'portal_authenticated', label: t('shareLinks.types.portalUsers', { defaultValue: 'Portal users' }) },
  ];
  const [existingLinks, setExistingLinks] = useState<IDocumentShareLink[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [isCreating, setIsCreating] = useState(false);
  const [showCreateForm, setShowCreateForm] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  // Create form state
  const [shareType, setShareType] = useState<ShareType>('public');
  const [password, setPassword] = useState('');
  const [hasExpiry, setHasExpiry] = useState(false);
  const [expiryDate, setExpiryDate] = useState<Date | undefined>(undefined);
  const [hasMaxDownloads, setHasMaxDownloads] = useState(false);
  const [maxDownloads, setMaxDownloads] = useState(DEFAULT_MAX_DOWNLOADS);

  const loadLinks = useCallback(async () => {
    setIsLoading(true);
    try {
      const result = await getShareLinksForDocument(documentId);
      if (Array.isArray(result)) {
        setExistingLinks(result);
      }
    } catch (error) {
      handleError(error, t('messages.shareLinksLoadFailed'));
    } finally {
      setIsLoading(false);
    }
  }, [documentId]);

  useEffect(() => {
    if (isOpen && documentId) {
      loadLinks();
    }
  }, [isOpen, documentId, loadLinks]);

  const resetForm = () => {
    setShareType('public');
    setPassword('');
    setHasExpiry(false);
    setExpiryDate(undefined);
    setHasMaxDownloads(false);
    setMaxDownloads(DEFAULT_MAX_DOWNLOADS);
    setShowCreateForm(false);
  };

  const handleCreate = async () => {
    if (shareType === 'password' && !password) {
      toast.error(t('messages.passwordRequired'));
      return;
    }

    setIsCreating(true);
    try {
      const input: ICreateShareLinkInput = {
        documentId,
        shareType,
        password: shareType === 'password' ? password : undefined,
        expiresAt: hasExpiry && expiryDate ? expiryDate : undefined,
        maxDownloads: hasMaxDownloads ? maxDownloads : undefined,
      };

      const result = await createShareLink(input);
      if ('code' in result) {
        toast.error(t('messages.shareLinkCreateFailed'));
        return;
      }

      toast.success(t('messages.shareLinkCreated'));
      resetForm();
      await loadLinks();

      // Copy the new link to clipboard
      const shareLink = result as IDocumentShareLink;
      const url = getShareUrl(shareLink.token);
      await navigator.clipboard.writeText(url);
      toast.success(t('messages.linkCopied'));
    } catch (error) {
      handleError(error, t('messages.shareLinkCreateFailed'));
    } finally {
      setIsCreating(false);
    }
  };

  const handleRevoke = async (shareId: string) => {
    try {
      const result = await revokeShareLink(shareId);
      if (result && typeof result === 'object' && Object.prototype.hasOwnProperty.call(result, 'code')) {
        toast.error(t('messages.shareLinkRevokeFailed'));
        return;
      }
      if (result) {
        toast.success(t('messages.shareLinkRevoked'));
        await loadLinks();
      }
    } catch (error) {
      handleError(error, t('messages.shareLinkRevokeFailed'));
    }
  };

  const handleCopy = async (token: string, shareId: string) => {
    const url = getShareUrl(token);
    await navigator.clipboard.writeText(url);
    setCopiedId(shareId);
    setTimeout(() => setCopiedId(null), 2000);
    toast.success(t('messages.linkCopied'));
  };

  const getShareTypeIcon = (type: ShareType) => {
    switch (type) {
      case 'public':
        return <Globe className="w-4 h-4" />;
      case 'password':
        return <Lock className="w-4 h-4" />;
      case 'portal_authenticated':
        return <Users className="w-4 h-4" />;
    }
  };

  const getShareTypeLabel = (type: ShareType) => {
    switch (type) {
      case 'public':
        return t('shareLinks.types.public', { defaultValue: 'Public' });
      case 'password':
        return t('shareLinks.types.password', { defaultValue: 'Password' });
      case 'portal_authenticated':
        return t('shareLinks.types.portal', { defaultValue: 'Portal' });
    }
  };

  return (
    <Dialog isOpen={isOpen} onClose={onClose} title={t('shareLinks.title', { defaultValue: 'Share link' })}>
      <DialogContent className="max-w-lg">
        <DialogDescription>
          {t('shareLinks.description', {
            name: documentName,
            defaultValue: 'Create and manage share links for “{{name}}”',
          })}
        </DialogDescription>

        <div className="space-y-field">
          {/* Existing Links */}
          {isLoading ? (
            <div className="flex items-center justify-center py-empty">
              <div className="animate-spin rounded-full h-6 w-6 border-b-2 border-primary"></div>
            </div>
          ) : (
            <>
              {existingLinks.length > 0 && (
                <div className="space-y-label">
                  <Label className="text-sm font-medium">{t('shareLinks.activeLinks', {
                    defaultValue: 'Active links',
                  })}</Label>
                  <div className="space-y-board-card max-h-48 overflow-auto">
                    {existingLinks.map((link) => (
                      <div
                        key={link.share_id}
                        className="flex items-center justify-between p-2 rounded-md border bg-muted/30"
                      >
                        <div className="flex items-center gap-toolbar min-w-0">
                          {getShareTypeIcon(link.share_type as ShareType)}
                          <div className="min-w-0">
                            <div className="flex items-center gap-toolbar">
                              <Badge variant="outline" className="text-xs">
                                {getShareTypeLabel(link.share_type as ShareType)}
                              </Badge>
                              {link.max_downloads && (
                                <span className="text-xs text-muted-foreground">
                                  {t('shareLinks.downloads', {
                                    used: link.download_count, max: link.max_downloads,
                                    defaultValue: '{{used}}/{{max}} downloads',
                                  })}
                                </span>
                              )}
                            </div>
                            <p className="text-xs text-muted-foreground truncate">
                              {t('shareLinks.created', {
                                date: formatDate(link.created_at),
                                defaultValue: 'Created {{date}}',
                              })}
                              {link.expires_at && ` • ${t('shareLinks.expires', {
                                date: formatDate(link.expires_at),
                                defaultValue: 'Expires {{date}}',
                              })}`}
                            </p>
                          </div>
                        </div>
                        <div className="flex items-center gap-1">
                          <Button
                            id={`share-copy-${link.share_id}`}
                            variant="ghost"
                            size="sm"
                            className="h-control w-control p-0"
                            onClick={() => handleCopy(link.token, link.share_id)}
                          >
                            {copiedId === link.share_id ? (
                              <Check className="w-4 h-4 text-green-600" />
                            ) : (
                              <Copy className="w-4 h-4" />
                            )}
                          </Button>
                          <Button
                            id={`share-open-${link.share_id}`}
                            variant="ghost"
                            size="sm"
                            className="h-control w-control p-0"
                            onClick={() => window.open(getShareUrl(link.token), '_blank')}
                          >
                            <ExternalLink className="w-4 h-4" />
                          </Button>
                          <Button
                            id={`share-revoke-${link.share_id}`}
                            variant="ghost"
                            size="sm"
                            className="h-control w-control p-0 text-destructive hover:text-destructive"
                            onClick={() => handleRevoke(link.share_id)}
                          >
                            <Trash2 className="w-4 h-4" />
                          </Button>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* Create New Link Form */}
              {showCreateForm ? (
                <div className="space-y-field border rounded-lg p-tile">
                  <CustomSelect
                    label={t('shareLinks.typeLabel', { defaultValue: 'Share type' })}
                    options={shareTypeOptions}
                    value={shareType}
                    onValueChange={(v) => setShareType(v as ShareType)}
                    placeholder={t('shareLinks.typePlaceholder', { defaultValue: 'Select share type' })}
                  />

                  {shareType === 'password' && (
                    <div className="space-y-label">
                      <Label>{t('shareLinks.types.password', { defaultValue: 'Password' })}</Label>
                      <Input
                        type="password"
                        value={password}
                        onChange={(e) => setPassword(e.target.value)}
                        placeholder={t('shareLinks.passwordPlaceholder', { defaultValue: 'Enter a password' })}
                      />
                    </div>
                  )}

                  <div className="flex items-center justify-between">
                    <Label htmlFor="hasExpiry">{t('shareLinks.setExpiration', {
                      defaultValue: 'Set expiration date',
                    })}</Label>
                    <Switch
                      id="hasExpiry"
                      checked={hasExpiry}
                      onCheckedChange={setHasExpiry}
                    />
                  </div>

                  {hasExpiry && (
                    <DateTimePicker
                      id="share-link-expiry"
                      value={expiryDate}
                      onChange={setExpiryDate}
                      clearable
                      minDate={new Date()}
                      placeholder={t('shareLinks.expirationPlaceholder', { defaultValue: 'Select expiration date' })}
                    />
                  )}

                  <div className="flex items-center justify-between">
                    <Label htmlFor="hasMaxDownloads">{t('shareLinks.limitDownloads', {
                      defaultValue: 'Limit downloads',
                    })}</Label>
                    <Switch
                      id="hasMaxDownloads"
                      checked={hasMaxDownloads}
                      onCheckedChange={setHasMaxDownloads}
                    />
                  </div>

                  {hasMaxDownloads && (
                    <NumericInput
                      maxDecimals={0}
                      min={1}
                      aria-label={t('shareLinks.maxDownloadsPlaceholder', { defaultValue: 'Max downloads' })}
                      value={maxDownloads}
                      onChange={(value) => setMaxDownloads(value ?? DEFAULT_MAX_DOWNLOADS)}
                    />
                  )}

                  <div className="flex gap-toolbar">
                    <Button
                      id="share-cancel"
                      variant="outline"
                      className="flex-1"
                      onClick={resetForm}
                      disabled={isCreating}
                    >
                      {tCommon('actions.cancel', { defaultValue: 'Cancel' })}
                    </Button>
                    <Button
                      id="share-create"
                      className="flex-1"
                      onClick={handleCreate}
                      disabled={isCreating || (shareType === 'password' && !password)}
                    >
                      {isCreating
                        ? t('folderSelector.creating', { defaultValue: 'Creating...' })
                        : t('shareLinks.create', { defaultValue: 'Create link' })}
                    </Button>
                  </div>
                </div>
              ) : (
                <CreateButton
                  id="share-new-link"
                  variant="outline"
                  className="w-full"
                  onClick={() => setShowCreateForm(true)}
                  label={t('shareLinks.createNew', { defaultValue: 'Add share link' })}
                />
              )}
            </>
          )}
        </div>

        <DialogFooter>
          <Button id="share-close" variant="outline" onClick={onClose}>
            {tCommon('actions.close', { defaultValue: 'Close' })}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
