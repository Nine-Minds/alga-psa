'use client';

import React, { useState } from 'react';
import { toast } from 'react-hot-toast';
import { Check, Link2, RotateCcw, Save, Settings, Share2, Star, Trash2 } from 'lucide-react';
import { Button } from '@alga-psa/ui/components/Button';
import { Input } from '@alga-psa/ui/components/Input';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import type { ListViewSummary } from '@alga-psa/types';
import type { ListViewsController } from '../hooks/useListViews';
import { MENU_SURFACE, MENU_MUTED, MENU_ROW_BUTTON } from './listViewMenuClasses';
import { ListViewMenuHeading } from './ListViewMenuHeading';

/** Sections get a search box once they hold more than this many views. */
const SEARCH_THRESHOLD = 8;

/** For a list whose default view is kept for a board or for everyone. */
export interface ListViewDefaults {
  /** Whose default "Default view" is right now. */
  source: 'board' | 'everyone';
  /** Only for those who may change it. */
  manage?: {
    /** Whose default a save writes. */
    scope: 'board' | 'everyone';
    canReset: boolean;
    isSaving: boolean;
    onSave: () => void;
    onReset: () => void;
  };
}

interface ListViewMenuViewsProps<F> {
  id: string;
  controller: ListViewsController<F>;
  defaults?: ListViewDefaults;
  /** Wraps what also closes the panel. */
  closeAnd: (run: () => void) => () => void;
  /** Both close the panel too. */
  onManage: (view: ListViewSummary<F>) => void;
  onDelete: (view: ListViewSummary<F>) => void;
}

type Section = 'mine' | 'shared';

/** The views half of `ListViewMenu`: the default view, my views and shared views. */
export function ListViewMenuViews<F>({ id, controller, defaults, closeAnd, onManage, onDelete }: ListViewMenuViewsProps<F>) {
  const { t } = useTranslation('common');
  const [queries, setQueries] = useState({ mine: '', shared: '' });
  const { activeView, isSaving, defaultViewId } = controller;

  const copyLink = async (view: ListViewSummary<F>) => {
    try {
      await navigator.clipboard.writeText(controller.linkFor(view.view_id));
      toast.success(t('listViews.toasts.linkCopied', 'Link copied'));
    } catch {
      toast.error(t('listViews.errors.copyFailed', 'The link could not be copied.'));
    }
  };

  const renderView = (view: ListViewSummary<F>, section: Section) => {
    const isStart = defaultViewId === view.view_id;
    const owner = section === 'shared' && !view.isOwner ? view.owner_name : '';
    const under = [isStart && t('listViews.labels.startView', 'My start view'), owner].filter(Boolean).join(' · ');
    const action = (key: string, label: string, icon: React.ReactNode, onClick: () => void) => (
      <Button
        id={`${id}-${key}-button`}
        data-view-id={view.view_id}
        type="button"
        variant="icon"
        size="xs"
        title={label}
        aria-label={label}
        disabled={isSaving}
        onClick={onClick}
      >
        {icon}
      </Button>
    );
    return (
      <li
        key={view.view_id}
        className="group flex items-center gap-toolbar rounded-md pr-fact hover:bg-[rgb(var(--color-border-100))] focus-within:bg-[rgb(var(--color-border-100))]"
        data-automation-id={`${id}-${section}-row`}
        data-view-id={view.view_id}
      >
        <Button
          id={`${id}-apply-${section}-view-button`}
          data-view-id={view.view_id}
          type="button"
          variant="ghost"
          size="sm"
          className={`${MENU_ROW_BUTTON} min-w-0 flex-1 hover:bg-transparent`}
          onClick={closeAnd(() => controller.applyView(view.view_id))}
        >
          <Check className={`h-4 w-4 shrink-0 ${activeView?.view_id === view.view_id ? '' : 'opacity-0'}`} aria-hidden />
          <span className="min-w-0 flex-1">
            <span className="flex items-center gap-toolbar">
              <span className="truncate">{view.name}</span>
              {section === 'shared' && view.isOwner && (
                <Share2 className={`h-3.5 w-3.5 shrink-0 ${MENU_MUTED}`} aria-label={t('listViews.labels.sharedByYou', 'Shared by you')} />
              )}
            </span>
            {under && (
              <span className={`flex items-center gap-toolbar text-xs ${MENU_MUTED}`}>
                {isStart && <Star className="h-3 w-3 shrink-0 fill-current text-[rgb(var(--color-primary-500))]" aria-hidden />}
                <span className="truncate">{under}</span>
              </span>
            )}
          </span>
        </Button>
        {/* Collapsed (not just transparent) until the row is hovered or focused, so idle rows give the name the full width. Always shown on touch, which has no hover. */}
        <div className="hidden shrink-0 items-center group-hover:flex group-focus-within:flex [@media(hover:none)]:flex">
          {action(
            'toggle-default',
            isStart
              ? t('listViews.actions.clearStartView', 'Stop using as my start view')
              : t('listViews.actions.setStartView', 'Set as my start view'),
            <Star className={`h-3.5 w-3.5 ${isStart ? 'fill-current' : ''}`} />,
            () => void controller.setDefault(isStart ? null : view.view_id),
          )}
          {action('copy-link', t('listViews.actions.copyLink', 'Copy link'), <Link2 className="h-3.5 w-3.5" />, () => void copyLink(view))}
          {view.canEdit && action(
            'manage-view',
            t('listViews.actions.manage', 'Manage'),
            <Settings className="h-3.5 w-3.5" />,
            () => onManage(view),
          )}
          {view.canEdit && action(
            'delete-view',
            t('listViews.actions.delete', 'Delete'),
            <Trash2 className="h-3.5 w-3.5" />,
            () => onDelete(view),
          )}
        </div>
      </li>
    );
  };

  const renderSection = (section: Section, title: string, emptyLabel: string, all: ListViewSummary<F>[]) => {
    const needle = queries[section].trim().toLowerCase();
    const visible = needle ? all.filter((view) => view.name.toLowerCase().includes(needle)) : all;
    return (
      <div data-automation-id={`${id}-${section}-section`}>
        {/* The header and search stay in sight, so a long section never hides which one you're in. */}
        <div className={`sticky top-0 z-10 ${MENU_SURFACE}`}>
          <ListViewMenuHeading>{title}</ListViewMenuHeading>
          {all.length > SEARCH_THRESHOLD && (
            <div className="px-inset-x pb-fact">
              <Input
                id={`${id}-${section}-search-input`}
                value={queries[section]}
                placeholder={t('listViews.searchPlaceholder', 'Search views')}
                aria-label={t('listViews.searchPlaceholder', 'Search views')}
                onChange={(event) => setQueries({ ...queries, [section]: event.target.value })}
              />
            </div>
          )}
        </div>
        {visible.length === 0 ? (
          <p className={`px-inset-x pb-fact text-sm ${MENU_MUTED}`}>
            {all.length === 0 ? emptyLabel : t('listViews.noMatches', 'No matching views')}
          </p>
        ) : (
          <ul className="px-fact">{visible.map((view) => renderView(view, section))}</ul>
        )}
      </div>
    );
  };

  const manage = defaults?.manage;
  const defaultView = (
    <div className="px-fact pt-fact">
      <Button
        id={`${id}-apply-default-view-button`}
        type="button"
        variant="ghost"
        size="sm"
        className={MENU_ROW_BUTTON}
        onClick={closeAnd(() => controller.applyView(null))}
      >
        <Check className={`h-4 w-4 shrink-0 ${activeView ? 'opacity-0' : ''}`} aria-hidden />
        <span>
          <span className="block">{t('listViews.defaultView', 'Default view')}</span>
          {defaults && (
            <span className={`block text-xs ${MENU_MUTED}`} data-automation-id={`${id}-default-source`}>
              {defaults.source === 'board'
                ? t('listViews.defaults.board', "This board's default")
                : t('listViews.defaults.everyone', 'Default for everyone')}
            </span>
          )}
        </span>
      </Button>
      {manage && (
        <div className="pl-indent">
          <Button id={`${id}-save-default`} type="button" variant="ghost" size="sm" className={MENU_ROW_BUTTON} disabled={manage.isSaving} onClick={manage.onSave}>
            <Save className="h-3.5 w-3.5 shrink-0" aria-hidden />
            {manage.scope === 'board'
              ? t('listViews.defaults.saveBoard', "Save as this board's default")
              : t('listViews.defaults.saveEveryone', 'Save as the default for everyone')}
          </Button>
          {/* The default for everyone is the last layer, so it has nothing to go back to. */}
          {manage.scope === 'board' && (
            <Button id={`${id}-reset-default`} type="button" variant="ghost" size="sm" className={MENU_ROW_BUTTON} disabled={manage.isSaving || !manage.canReset} onClick={manage.onReset}>
              <RotateCcw className="h-3.5 w-3.5 shrink-0" aria-hidden />
              {t('listViews.defaults.resetBoard', 'Reset this board to the default for everyone')}
            </Button>
          )}
        </div>
      )}
    </div>
  );

  return (
    <>
      {defaultView}
      {renderSection('mine', t('listViews.sections.mine', 'My views'), t('listViews.sections.mineEmpty', 'No private views yet'), controller.myViews)}
      {renderSection('shared', t('listViews.sections.shared', 'Shared views'), t('listViews.sections.sharedEmpty', 'No shared views yet'), controller.sharedViews)}
    </>
  );
}
