'use client';

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeftRight,
  BookOpen,
  ExternalLink,
  FileText,
  GitBranch,
  Github,
  Globe,
  Hash,
  Link,
  Link2,
  Loader2,
  Mail,
  MessageSquare,
  MessagesSquare,
  MoreVertical,
  Plug,
  SquareKanban,
  Ticket,
  Webhook,
  type LucideIcon,
} from 'lucide-react';
import { Button } from '@alga-psa/ui/components/Button';
import { CreateButton } from '@alga-psa/ui/components/CreateButton';
import { Input } from '@alga-psa/ui/components/Input';
import { Label } from '@alga-psa/ui/components/Label';
import { Badge } from '@alga-psa/ui/components/Badge';
import { ContentCard } from '@alga-psa/ui/components';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import { Dialog, DialogContent } from '@alga-psa/ui/components/Dialog';
import { ConfirmationDialog } from '@alga-psa/ui/components/ConfirmationDialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@alga-psa/ui/components/DropdownMenu';
import {
  getErrorMessage,
  isActionMessageError,
  isActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import type { ExternalLinkRelationship, ExternalSystemActor } from '@alga-psa/types';
import { ExternalLinkFields, resolveExternalLinkPreview } from './ExternalLinkFields';
import type {
  ExternalSystemOption,
  ITicketExternalLinkView,
} from '../../actions/externalLinks/externalLinkActions';
import { useTicketDataSource, useTicketScreenReadOnly } from './TicketDataSourceContext';

/**
 * Ticket detail section listing structured external-system references.
 * Ticket-level links only: comment-level links are data/API-only in this pass.
 * See docs/plans/2026-09-13-ticket-external-system-link-plan.md §5.
 */

interface TicketExternalLinksSectionProps {
  id?: string;
  ticketId: string;
  initialLinks?: ITicketExternalLinkView[];
  onLinksChanged?: (links: ITicketExternalLinkView[]) => void;
  disabled?: boolean;
}

const RELATIONSHIPS: ExternalLinkRelationship[] = ['origin', 'mirror', 'reference'];

const RELATIONSHIP_DESCRIPTION_FALLBACKS: Record<ExternalLinkRelationship, string> = {
  origin: "Where this ticket started. Each ticket can have one origin link, which sets its origin badge.",
  mirror: 'Another record tracking the same work as this ticket.',
  reference: 'Supporting information for this ticket.',
};

function isReturnedActionError(value: unknown): value is { actionError: string } | { permissionError: string } {
  return isActionMessageError(value) || isActionPermissionError(value);
}

function toLucideName(iconName: string): string {
  return iconName
    .split(/[^a-zA-Z0-9]+/)
    .filter(Boolean)
    .map((segment) => segment.charAt(0).toUpperCase() + segment.slice(1))
    .join('');
}

const EXTERNAL_SYSTEM_ICON_MAP: Record<string, LucideIcon> = {
  ArrowLeftRight,
  BookOpen,
  ExternalLink,
  FileText,
  GitBranch,
  Github,
  Globe,
  Hash,
  Link,
  Link2,
  Mail,
  MessageSquare,
  MessagesSquare,
  Plug,
  SquareKanban,
  Ticket,
  Webhook,
};

function ExternalSystemIcon({ iconName, className = 'h-4 w-4' }: { iconName: string; className?: string }) {
  const IconComponent = EXTERNAL_SYSTEM_ICON_MAP[toLucideName(iconName)] ?? Link2;
  return <IconComponent className={className} aria-hidden />;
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

const TicketExternalLinksSection: React.FC<TicketExternalLinksSectionProps> = ({
  id = 'ticket-external-links-section',
  ticketId,
  initialLinks,
  onLinksChanged,
  disabled: disabledProp = false,
}) => {
  const { t } = useTranslation('features/tickets');
  // A read-only ticket screen (for example an ended workspace) shows the section without edits.
  const screenReadOnly = useTicketScreenReadOnly();
  const disabled = disabledProp || screenReadOnly;
  const {
    addExternalLink,
    getTicketExternalLinks,
    listExternalSystems,
    removeExternalLink,
    updateExternalLink,
  } = useTicketDataSource().externalLinks;

  const [links, setLinks] = useState<ITicketExternalLinkView[]>(initialLinks ?? []);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [systems, setSystems] = useState<ExternalSystemOption[]>([]);
  const [systemsLoading, setSystemsLoading] = useState(false);

  const [isDialogOpen, setIsDialogOpen] = useState(false);
  const [editingLink, setEditingLink] = useState<ITicketExternalLinkView | null>(null);
  const [form, setForm] = useState<LinkFormState>(EMPTY_FORM);
  const [dialogError, setDialogError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const [pendingRemove, setPendingRemove] = useState<ITicketExternalLinkView | null>(null);
  const [removing, setRemoving] = useState(false);

  const linksRef = useRef<ITicketExternalLinkView[]>(links);

  const applyLinks = useCallback(
    (next: ITicketExternalLinkView[]) => {
      linksRef.current = next;
      setLinks(next);
      onLinksChanged?.(next);
    },
    [onLinksChanged],
  );

  const reloadLinks = useCallback(async () => {
    const fetched = await getTicketExternalLinks(ticketId);
    if (isReturnedActionError(fetched)) {
      setError(getErrorMessage(fetched));
      return linksRef.current;
    }
    applyLinks(fetched);
    setError(null);
    return fetched;
  }, [ticketId, applyLinks]);

  useEffect(() => {
    if (initialLinks !== undefined || !ticketId) return;
    let cancelled = false;
    setIsLoading(true);
    getTicketExternalLinks(ticketId)
      .then((fetched) => {
        if (cancelled) return;
        if (isReturnedActionError(fetched)) {
          setError(getErrorMessage(fetched));
          return;
        }
        applyLinks(fetched);
      })
      .catch((err) => {
        // An unmounted section has no reader for this failure (the ticket was left or re-keyed).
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
  }, [ticketId]);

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

  const ticketLevelLinks = useMemo(
    () => links.filter((link) => link.entity_type === 'ticket'),
    [links],
  );

  const loadSystems = useCallback(async () => {
    setSystemsLoading(true);
    try {
      const result = await listExternalSystems();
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
  }, []);

  const selectedSystem = useMemo(
    () => systems.find((system) => system.key === form.system) ?? null,
    [systems, form.system],
  );

  const previewHref = useMemo(
    () => resolveExternalLinkPreview(selectedSystem, form),
    [selectedSystem, form],
  );

  const hasOtherOrigin = useMemo(
    () => ticketLevelLinks.some((link) => link.relationship === 'origin' && link.link_id !== editingLink?.link_id),
    [ticketLevelLinks, editingLink?.link_id],
  );

  const openAdd = useCallback(() => {
    setEditingLink(null);
    setForm({ ...EMPTY_FORM });
    setDialogError(null);
    setIsDialogOpen(true);
    if (systems.length === 0) void loadSystems();
  }, [systems.length, loadSystems]);

  const openEdit = useCallback(
    (link: ITicketExternalLinkView) => {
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
      const actor = mergeActor(
        editingLink?.actor,
        form.actorHandle,
        form.actorDisplay,
      );

      let result;
      if (editingLink) {
        result = await updateExternalLink(editingLink.link_id, {
          relationship: form.relationship,
          portal_visible: form.portalVisible,
          url: form.url.trim() || null,
          title: form.title.trim() || null,
          actor,
        });
      } else {
        result = await addExternalLink({
          ticket_id: ticketId,
          entity_type: 'ticket',
          system: form.system,
          external_id: form.externalId.trim(),
          realm: form.realm.trim() || null,
          url: form.url.trim() || null,
          title: form.title.trim() || null,
          relationship: form.relationship,
          portal_visible: form.portalVisible,
          actor,
        });
      }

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
  }, [editingLink, form, ticketId, reloadLinks, selectedSystem, t]);

  const handleRemove = useCallback(async () => {
    if (!pendingRemove) return;
    setRemoving(true);
    try {
      const result = await removeExternalLink(pendingRemove.link_id);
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
  }, [pendingRemove, reloadLinks]);

  const relationshipLabel = useCallback(
    (relationship: ExternalLinkRelationship) =>
      t(`externalLinks.relationship.${relationship}`, relationship),
    [t],
  );

  const relationshipDescription = useCallback(
    (relationship: ExternalLinkRelationship) =>
      t(
        `externalLinks.relationshipDescription.${relationship}`,
        RELATIONSHIP_DESCRIPTION_FALLBACKS[relationship],
      ),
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
      defaultExpanded={ticketLevelLinks.length > 0}
      title={t('externalLinks.title', 'External links')}
      headerIcon={<ExternalLink className="h-5 w-5" />}
      count={ticketLevelLinks.length}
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
        ) : ticketLevelLinks.length === 0 ? (
          <p className="text-sm text-[rgb(var(--color-text-500))]">
            {t('externalLinks.empty', 'No external links')}
          </p>
        ) : (
          <div className="space-y-fact">
            {ticketLevelLinks.map((link) => {
              const systemLabel = link.system === 'psa_import' ? t('externalLinks.previousPsa', 'Previous PSA') : link.display.label;
              const labelText = link.realm
                ? `${link.realm}/${link.external_id}`
                : link.external_id;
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
                        title={`${link.title ?? systemLabel} · ${labelText}`}
                        className="flex max-w-full flex-col text-sm text-primary-600 hover:underline dark:text-primary-400"
                      >
                        <span className="truncate font-medium">{link.title ?? systemLabel}</span>
                        <span className="truncate text-[rgb(var(--color-text-600))]">
                          {link.title ? `${systemLabel} · ${labelText}` : labelText}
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
                        <span className="truncate font-medium">{link.title ?? systemLabel}</span>
                        <span className="truncate text-[rgb(var(--color-text-600))]">
                          {link.title ? `${systemLabel} · ${labelText}` : labelText}
                        </span>
                      </span>
                    )}
                    <div className="flex flex-wrap items-center gap-1">
                      <Badge size="sm" variant={link.relationship === 'origin' ? 'info' : 'default-muted'}>
                        {relationshipLabel(link.relationship)}
                      </Badge>
                      <Badge size="sm" variant={link.portal_visible ? 'info' : 'default-muted'}>
                        {link.portal_visible
                          ? t('externalLinks.visibility.shared', 'Visible in client portal')
                          : t('externalLinks.visibility.internal', 'Internal only')}
                      </Badge>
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

        {!isLoading && ticketLevelLinks.length === 0 && !disabled ? (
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
              value={form}
              onChange={(patch) => setForm((prev) => ({ ...prev, ...patch }))}
              lockIdentity={editingLink !== null}
            />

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
                {t('externalLinks.visibility.help', 'Customers with access to this ticket can see this link. Sharing the link does not grant access to the external system.')}
              </p>
            </div>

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
                {relationshipDescription(form.relationship)}
                {hasOtherOrigin && form.relationship !== 'origin'
                  ? ` ${t('externalLinks.fields.originExistsHint', 'This ticket already has an origin link.')}`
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
        message={t(
          'externalLinks.removeDialog.message',
          'Remove this external link from the ticket?',
        )}
        confirmLabel={t('externalLinks.actions.remove', 'Remove')}
        cancelLabel={t('externalLinks.actions.cancel', 'Cancel')}
        isConfirming={removing}
      />
    </ContentCard>
  );
};

export { TicketExternalLinksSection };
export type { TicketExternalLinksSectionProps };
export default TicketExternalLinksSection;
