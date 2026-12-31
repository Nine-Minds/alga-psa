'use client';

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ExternalLink, Loader2, MoreVertical } from 'lucide-react';
import {
  externalRecordReference,
  type ExternalEntityLinkEntityType,
  type ExternalLinkRelationship,
  type ExternalSystemActor,
  type ExternalSystemOption,
} from '@alga-psa/types';
import { Button } from '../Button';
import { CreateButton } from '../CreateButton';
import { Input } from '../Input';
import { Label } from '../Label';
import { Badge } from '../Badge';
import { ContentCard } from '../ContentCard';
import CustomSelect from '../CustomSelect';
import { Dialog, DialogContent } from '../Dialog';
import { ConfirmationDialog } from '../ConfirmationDialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '../DropdownMenu';
import {
  getErrorMessage,
  isActionMessageError,
  isActionPermissionError,
} from '../../lib/errorHandling';
import { useTranslation } from '../../lib/i18n/client';
import { ExternalLinkFields, resolveExternalLinkPreview } from './ExternalLinkFields';
import { ExternalSystemIcon } from './ExternalSystemIcon';
import { useExternalSystemLabel } from './useExternalSystemLabel';
import type { ExternalLinkItem, ExternalLinksCopy, ExternalLinksDataSource } from './types';

/**
 * The external-system references of a ticket, a project or a project task, with add, edit and remove.
 * It shows the links of its own level; links on comments are only passed on through `onLinksChanged`.
 * The record's own actions and wording come in as `dataSource` and `copy`; everything else is shared copy,
 * kept in the features/tickets namespace.
 */

interface ExternalLinksSectionProps<Link extends ExternalLinkItem> {
  id: string;
  entityType: Extract<ExternalEntityLinkEntityType, 'ticket' | 'project' | 'project_task'>;
  entityId: string;
  dataSource: ExternalLinksDataSource<Link>;
  copy: ExternalLinksCopy;
  /** Links the host already has. Without them the section loads its own. */
  initialLinks?: Link[];
  onLinksChanged?: (links: Link[]) => void;
  disabled?: boolean;
  /** Offers to show a link in the client portal, and says which links are shown there. */
  allowPortalVisibility?: boolean;
}

const RELATIONSHIPS: ExternalLinkRelationship[] = ['origin', 'mirror', 'reference'];

function isReturnedActionError(value: unknown): value is { actionError: string } | { permissionError: string } {
  return isActionMessageError(value) || isActionPermissionError(value);
}

interface LinkFormState {
  portalVisible: boolean;
  system: string;
  externalId: string;
  realm: string;
  url: string;
  title: string;
  relationship: ExternalLinkRelationship;
  actorHandle: string;
  actorDisplay: string;
}

const EMPTY_FORM: LinkFormState = {
  portalVisible: false,
  system: '',
  externalId: '',
  realm: '',
  url: '',
  title: '',
  relationship: 'reference',
  actorHandle: '',
  actorDisplay: '',
};

/**
 * The dialog edits only the actor's handle and display name. Any other actor
 * fields supplied through the API (id, url) are not editable here, so they are
 * carried forward from the existing link rather than dropped on save.
 */
function mergeActor(
  existing: ExternalSystemActor | null | undefined,
  handle: string,
  displayName: string,
): ExternalSystemActor | null {
  const nextHandle = handle.trim() || null;
  const nextDisplayName = displayName.trim() || null;
  const id = existing?.id ?? null;
  const url = existing?.url ?? null;
  if (!nextHandle && !nextDisplayName && !id && !url) {
    return null;
  }
  const actor: ExternalSystemActor = { handle: nextHandle, display_name: nextDisplayName };
  if (id) actor.id = id;
  if (url) actor.url = url;
  return actor;
}

export function ExternalLinksSection<Link extends ExternalLinkItem>({
  id,
  entityType,
  entityId,
  dataSource,
  copy,
  initialLinks,
  onLinksChanged,
  disabled = false,
  allowPortalVisibility = false,
}: ExternalLinksSectionProps<Link>) {
  const { t } = useTranslation('features/tickets');
  const systemLabel = useExternalSystemLabel();

  const [links, setLinks] = useState<Link[]>(initialLinks ?? []);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [systems, setSystems] = useState<ExternalSystemOption[]>([]);
  const [systemsLoading, setSystemsLoading] = useState(false);

  const [isDialogOpen, setIsDialogOpen] = useState(false);
  const [editingLink, setEditingLink] = useState<Link | null>(null);
  const [form, setForm] = useState<LinkFormState>(EMPTY_FORM);
  const [dialogError, setDialogError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const [pendingRemove, setPendingRemove] = useState<Link | null>(null);
  const [removing, setRemoving] = useState(false);

  const linksRef = useRef<Link[]>(links);

  const applyLinks = useCallback(
    (next: Link[]) => {
      linksRef.current = next;
      setLinks(next);
      onLinksChanged?.(next);
    },
    [onLinksChanged],
  );

  const reloadLinks = useCallback(async () => {
    const fetched = await dataSource.list();
    if (isReturnedActionError(fetched)) {
      setError(getErrorMessage(fetched));
      return linksRef.current;
    }
    applyLinks(fetched);
    setError(null);
    return fetched;
  }, [dataSource, applyLinks]);

  useEffect(() => {
    if (initialLinks !== undefined || !entityId) return;
    let cancelled = false;
    setIsLoading(true);
    dataSource.list()
      .then((fetched) => {
        if (cancelled) return;
        if (isReturnedActionError(fetched)) {
          setError(getErrorMessage(fetched));
          return;
        }
        applyLinks(fetched);
      })
      .catch((err) => {
        // An unmounted section has no reader for this failure (its record was left or re-keyed).
        // LEVERAGE: pattern cancellable-mount-fetch — fetch on mount, drop state and error reporting once cancelled; 3 sites in ticket sections.
        if (!cancelled) console.error('Error fetching external links:', err);
      })
      .finally(() => {
        if (!cancelled) setIsLoading(false);
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [entityId]);

  // Sync from props when the content changes.
  const prevInitialSignature = useRef<string | null>(null);
  useEffect(() => {
    if (!initialLinks) return;
    const signature = initialLinks
      .map((link) => `${link.link_id}:${link.relationship}:${link.url ?? ''}:${link.external_id}`)
      .join(',');
    if (signature !== prevInitialSignature.current) {
      prevInitialSignature.current = signature;
      linksRef.current = initialLinks;
      setLinks(initialLinks);
    }
  }, [initialLinks]);

  const ownLinks = useMemo(
    () => links.filter((link) => link.entity_type === entityType),
    [links, entityType],
  );

  const loadSystems = useCallback(async () => {
    setSystemsLoading(true);
    try {
      const result = await dataSource.listSystems();
      if (isReturnedActionError(result)) {
        setDialogError(getErrorMessage(result));
        return;
      }
      setSystems(result);
    } catch (err) {
      setDialogError(getErrorMessage(err));
    } finally {
      setSystemsLoading(false);
    }
  }, [dataSource]);

  const selectedSystem = useMemo(
    () => systems.find((system) => system.key === form.system) ?? null,
    [systems, form.system],
  );

  const previewHref = useMemo(
    () => resolveExternalLinkPreview(selectedSystem, form, entityType),
    [selectedSystem, form, entityType],
  );

  const hasOtherOrigin = useMemo(
    () => ownLinks.some((link) => link.relationship === 'origin' && link.link_id !== editingLink?.link_id),
    [ownLinks, editingLink?.link_id],
  );

  const openAdd = useCallback(() => {
    setEditingLink(null);
    setForm({ ...EMPTY_FORM });
    setDialogError(null);
    setIsDialogOpen(true);
    if (systems.length === 0) void loadSystems();
  }, [systems.length, loadSystems]);

  const openEdit = useCallback(
    (link: Link) => {
      setEditingLink(link);
      setForm({
        portalVisible: link.portal_visible === true,
        system: link.system,
        externalId: link.external_id,
        realm: link.realm ?? '',
        url: link.url ?? '',
        title: link.title ?? '',
        relationship: link.relationship,
        actorHandle: link.actor?.handle ?? '',
        actorDisplay: link.actor?.display_name ?? '',
      });
      setDialogError(null);
      setIsDialogOpen(true);
      if (systems.length === 0) void loadSystems();
    },
    [systems.length, loadSystems],
  );

  const handleSave = useCallback(async () => {
    setDialogError(null);
    if (!editingLink) {
      if (!form.system) {
        setDialogError(t('externalLinks.errors.systemRequired', 'Choose an external system.'));
        return;
      }
      if (!form.externalId.trim()) {
        setDialogError(t('externalLinks.errors.externalIdRequired', 'External ID is required'));
        return;
      }
    }
    // Match the server destination contract, including retained text identities.
    if (selectedSystem && !previewHref && !(selectedSystem.allowTextIdentity && !form.url.trim())) {
      setDialogError(
        t(
          'externalLinks.errors.urlRequired',
          'A URL is required for systems without a URL template.',
        ),
      );
      return;
    }
    setSaving(true);
    try {
      const patch = {
        relationship: form.relationship,
        ...(allowPortalVisibility ? { portal_visible: form.portalVisible } : {}),
        url: form.url.trim() || null,
        title: form.title.trim() || null,
        actor: mergeActor(editingLink?.actor, form.actorHandle, form.actorDisplay),
      };
      const result = editingLink
        ? await dataSource.update(editingLink.link_id, patch)
        : await dataSource.add({
          ...patch,
          system: form.system,
          external_id: form.externalId.trim(),
          realm: form.realm.trim() || null,
        });

      if (isReturnedActionError(result)) {
        setDialogError(getErrorMessage(result));
        return;
      }
      setIsDialogOpen(false);
      await reloadLinks();
    } catch (err) {
      setDialogError(getErrorMessage(err));
    } finally {
      setSaving(false);
    }
  }, [allowPortalVisibility, dataSource, editingLink, form, previewHref, reloadLinks, selectedSystem, t]);

  const handleRemove = useCallback(async () => {
    if (!pendingRemove) return;
    setRemoving(true);
    try {
      const result = await dataSource.remove(pendingRemove.link_id);
      if (isReturnedActionError(result)) {
        setError(getErrorMessage(result));
        return;
      }
      setPendingRemove(null);
      await reloadLinks();
    } catch (err) {
      setError(getErrorMessage(err));
    } finally {
      setRemoving(false);
    }
  }, [dataSource, pendingRemove, reloadLinks]);

  const relationshipLabel = useCallback(
    (relationship: ExternalLinkRelationship) =>
      t(`externalLinks.relationship.${relationship}`, relationship),
    [t],
  );

  const relationshipOptions = useMemo(
    () =>
      RELATIONSHIPS.map((relationship) => ({
        value: relationship,
        label: relationshipLabel(relationship),
        disabled: relationship === 'origin' && hasOtherOrigin,
      })),
    [relationshipLabel, hasOtherOrigin],
  );

  const dialogFooter = (
    <div className="flex justify-end space-x-toolbar">
      <Button
        id={`${id}-dialog-cancel`}
        type="button"
        variant="ghost"
        onClick={() => setIsDialogOpen(false)}
        disabled={saving}
      >
        {t('externalLinks.actions.cancel', 'Cancel')}
      </Button>
      <Button
        id={`${id}-dialog-save`}
        type="button"
        onClick={() => void handleSave()}
        disabled={saving}
      >
        {saving ? <Loader2 className="mr-toolbar h-4 w-4 animate-spin" /> : null}
        {editingLink
          ? t('common:actions.saveChanges')
          : t('externalLinks.actions.add', 'Add link')}
      </Button>
    </div>
  );

  return (
    <ContentCard
      id={id}
      collapsible
      defaultExpanded={ownLinks.length > 0}
      title={t('externalLinks.title', 'External links')}
      headerIcon={<ExternalLink className="h-5 w-5" />}
      count={ownLinks.length}
      addButton={
        disabled
          ? undefined
          : {
              id: `${id}-add-button`,
              label: t('externalLinks.actions.add', 'Add link'),
              onClick: openAdd,
            }
      }
    >
      <div className="space-y-2">
        {error ? (
          <p id={`${id}-error`} className="text-sm text-red-600 dark:text-red-400">
            {error}
          </p>
        ) : null}

        {isLoading ? (
          <p className="flex items-center gap-toolbar text-sm text-[rgb(var(--color-text-500))]">
            <Loader2 className="h-4 w-4 animate-spin" />
            {t('externalLinks.loading', 'Loading external links...')}
          </p>
        ) : ownLinks.length === 0 ? (
          <p className="text-sm text-[rgb(var(--color-text-500))]">
            {t('externalLinks.empty', 'No external links')}
          </p>
        ) : (
          <div className="space-y-fact">
            {ownLinks.map((link) => {
              const label = systemLabel(link.system, link.display.label);
              const labelText = externalRecordReference(link);
              return (
                <div
                  key={link.link_id}
                  id={`${id}-row-${link.link_id}`}
                  className="group flex items-center gap-toolbar rounded-md px-2 py-1.5 transition-colors hover:bg-[rgb(var(--color-border-50))]"
                >
                  <ExternalSystemIcon iconName={link.display.icon} />
                  <div className="flex min-w-0 flex-1 flex-col items-start gap-fact">
                    {link.display.href ? (
                      <a
                        id={`${id}-link-${link.link_id}`}
                        href={link.display.href}
                        target="_blank"
                        rel="noopener noreferrer"
                        title={`${link.title ?? label} · ${labelText}`}
                        className="flex max-w-full flex-col text-sm text-primary-600 hover:underline dark:text-primary-400"
                      >
                        <span className="truncate font-medium">{link.title ?? label}</span>
                        <span className="truncate text-[rgb(var(--color-text-600))]">
                          {link.title ? `${label} · ${labelText}` : labelText}
                        </span>
                      </a>
                    ) : (
                      <span
                        className="flex max-w-full flex-col text-sm"
                        title={t(
                          'externalLinks.noUrl',
                          'No URL available for this reference',
                        )}
                      >
                        <span className="truncate font-medium">{link.title ?? label}</span>
                        <span className="truncate text-[rgb(var(--color-text-600))]">
                          {link.title ? `${label} · ${labelText}` : labelText}
                        </span>
                      </span>
                    )}
                    <div className="flex flex-wrap items-center gap-1">
                      <Badge size="sm" variant={link.relationship === 'origin' ? 'info' : 'default-muted'}>
                        {relationshipLabel(link.relationship)}
                      </Badge>
                      {allowPortalVisibility ? (
                        <Badge size="sm" variant={link.portal_visible ? 'info' : 'default-muted'}>
                          {link.portal_visible
                            ? t('externalLinks.visibility.shared', 'Visible in client portal')
                            : t('externalLinks.visibility.internal', 'Internal only')}
                        </Badge>
                      ) : null}
                      {link.actor?.handle ? (
                        <span className="truncate text-xs text-[rgb(var(--color-text-500))]">
                          @{link.actor.handle}
                        </span>
                      ) : null}
                    </div>
                  </div>

                  {!disabled ? (
                    <DropdownMenu>
                      <DropdownMenuTrigger asChild>
                        <Button
                          id={`${id}-actions-${link.link_id}`}
                          variant="ghost"
                          className="h-7 w-7 p-0 opacity-0 group-hover:opacity-100"
                          onClick={(event) => event.stopPropagation()}
                        >
                          <span className="sr-only">
                            {t('externalLinks.actions.menu', 'Link actions')}
                          </span>
                          <MoreVertical className="h-4 w-4" />
                        </Button>
                      </DropdownMenuTrigger>
                      <DropdownMenuContent align="end">
                        <DropdownMenuItem
                          id={`${id}-edit-${link.link_id}`}
                          onSelect={() => openEdit(link)}
                        >
                          {t('externalLinks.actions.edit', 'Edit')}
                        </DropdownMenuItem>
                        <DropdownMenuItem
                          id={`${id}-remove-${link.link_id}`}
                          className="text-red-600 focus:text-red-600 dark:text-red-400 dark:focus:text-red-400"
                          onSelect={() => setPendingRemove(link)}
                        >
                          {t('externalLinks.actions.remove', 'Remove')}
                        </DropdownMenuItem>
                      </DropdownMenuContent>
                    </DropdownMenu>
                  ) : null}
                </div>
              );
            })}
          </div>
        )}

        {!isLoading && ownLinks.length === 0 && !disabled ? (
          <CreateButton
            id={`${id}-empty-add-button`}
            type="button"
            variant="outline"
            size="sm"
            onClick={openAdd}
            label={t('externalLinks.actions.add', 'Add link')}
          />
        ) : null}
      </div>

      <Dialog
        id={`${id}-dialog`}
        isOpen={isDialogOpen}
        onClose={() => setIsDialogOpen(false)}
        title={
          editingLink
            ? t('externalLinks.dialog.editTitle', 'Edit external link')
            : t('externalLinks.dialog.addTitle', 'Add external link')
        }
        className="max-w-lg"
        footer={dialogFooter}
      >
        <DialogContent>
          <form
            id={`${id}-form`}
            className="space-y-field"
            onSubmit={(event) => {
              event.preventDefault();
              // React bubbles this out of the dialog, and the section may sit inside another form.
              event.stopPropagation();
              void handleSave();
            }}
          >
            {dialogError ? (
              <p id={`${id}-dialog-error`} className="text-sm text-red-600 dark:text-red-400">
                {dialogError}
              </p>
            ) : null}

            <p className="text-sm text-[rgb(var(--color-text-600))]">
              {t('externalLinks.dialog.intro', 'Adding a link does not sync data between systems.')}
            </p>

            <ExternalLinkFields
              id={id}
              systems={systems}
              systemsLoading={systemsLoading}
              entityType={entityType}
              value={form}
              onChange={(patch) => setForm((prev) => ({ ...prev, ...patch }))}
              lockIdentity={editingLink !== null}
            />

            {allowPortalVisibility ? (
              <div className="space-y-label">
                <Label htmlFor={`${id}-visibility`}>
                  {t('externalLinks.visibility.label', 'Visibility')}
                </Label>
                <CustomSelect
                  id={`${id}-visibility`}
                  value={form.portalVisible ? 'shared' : 'internal'}
                  options={[
                    { value: 'internal', label: t('externalLinks.visibility.internal', 'Internal only') },
                    { value: 'shared', label: t('externalLinks.visibility.shared', 'Visible in client portal') },
                  ]}
                  onValueChange={(value) => setForm((prev) => ({ ...prev, portalVisible: value === 'shared' }))}
                />
                <p className="text-xs text-[rgb(var(--color-text-500))]">
                  {copy.visibilityHelp}
                </p>
              </div>
            ) : null}

            <div className="space-y-label">
              <Label htmlFor={`${id}-relationship`}>
                {t('externalLinks.fields.relationship', 'Relationship')}
              </Label>
              <CustomSelect
                id={`${id}-relationship`}
                options={relationshipOptions}
                value={form.relationship}
                onValueChange={(value) =>
                  setForm((prev) => ({ ...prev, relationship: value as ExternalLinkRelationship }))
                }
              />
              <p className="text-xs text-[rgb(var(--color-text-500))]">
                {copy.relationshipDescription[form.relationship]}
                {hasOtherOrigin && form.relationship !== 'origin'
                  ? ` ${copy.originExistsHint}`
                  : null}
              </p>
            </div>

            <details className="rounded-md border border-[rgb(var(--color-border-200))] p-tile">
              <summary className="cursor-pointer text-sm text-[rgb(var(--color-text-600))]">
                {t('externalLinks.fields.actorGroup', 'Person or account (optional)')}
              </summary>
              <div className="mt-field space-y-field">
                <p className="text-xs text-[rgb(var(--color-text-500))]">
                  {t(
                    'externalLinks.fields.actorHint',
                    'The person or account associated with the linked record in the external system.',
                  )}
                </p>
                <div className="space-y-label">
                  <Label htmlFor={`${id}-actor-handle`}>
                    {t('externalLinks.fields.actorHandle', 'Username or handle')}
                  </Label>
                  <Input
                    id={`${id}-actor-handle`}
                    value={form.actorHandle}
                    onChange={(event) => setForm((prev) => ({ ...prev, actorHandle: event.target.value }))}
                  />
                </div>
                <div className="space-y-label">
                  <Label htmlFor={`${id}-actor-display`}>
                    {t('externalLinks.fields.actorDisplay', 'Display name')}
                  </Label>
                  <Input
                    id={`${id}-actor-display`}
                    value={form.actorDisplay}
                    onChange={(event) => setForm((prev) => ({ ...prev, actorDisplay: event.target.value }))}
                  />
                </div>
              </div>
            </details>
          </form>
        </DialogContent>
      </Dialog>

      <ConfirmationDialog
        id={`${id}-remove-dialog`}
        isOpen={pendingRemove !== null}
        onClose={() => setPendingRemove(null)}
        onConfirm={() => void handleRemove()}
        title={t('externalLinks.removeDialog.title', 'Remove external link')}
        message={copy.removeMessage}
        confirmLabel={t('externalLinks.actions.remove', 'Remove')}
        cancelLabel={t('externalLinks.actions.cancel', 'Cancel')}
        isConfirming={removing}
      />
    </ContentCard>
  );
}
