'use client';

import React, { useRef, useState } from 'react';
import { ChevronDown, Settings2 } from 'lucide-react';
import { Popover, PopoverContent, PopoverTrigger } from '@alga-psa/ui/components/Popover';
import { Button } from '@alga-psa/ui/components/Button';
import { ConfirmationDialog } from '@alga-psa/ui/components/ConfirmationDialog';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import type { ListViewSummary } from '@alga-psa/types';
import type { ListViewsController } from '../hooks/useListViews';
import { splitListColumns } from '../lib/listColumns';
import { MENU_LINE, MENU_MUTED, MENU_ROW_BUTTON } from './listViewMenuClasses';
import { ListViewMenuLook, type ListViewLook } from './ListViewMenuLook';
import { ListViewMenuViews, type ListViewDefaults } from './ListViewMenuViews';
import { ListViewSaveDialog } from './ListViewSaveDialog';

const DOT = 'h-1.5 w-1.5 shrink-0 rounded-full bg-[rgb(var(--color-primary-500))]';

export interface ListViewMenuProps<F = Record<string, unknown>> extends ListViewLook {
  /** Id prefix, e.g. `tickets-view-picker`. Every interactive element derives its id from it. */
  id: string;
  /** The saved views, from `useListViews`. Without it the panel holds only how the view looks. */
  controller?: ListViewsController<F>;
  defaults?: ListViewDefaults;
}

type DialogState<F> =
  | { kind: 'none' | 'create' }
  | { kind: 'manage' | 'delete'; view: ListViewSummary<F> };

/**
 * The one view button of a list, at the end of its filter row: saved views at the left, columns,
 * density and display at the right, saving below. Without saved views display stands at the left. A list joins with its `useListViews` controller,
 * a column catalog (`useListColumns`), or both. See "List view control" in
 * docs/ui/design_guidelines.md.
 */
export function ListViewMenu<F>({ id, controller, defaults, ...look }: ListViewMenuProps<F>) {
  const { t } = useTranslation('common');
  const [open, setOpen] = useState(false);
  const [dialog, setDialog] = useState<DialogState<F>>({ kind: 'none' });
  const { activeView, isSaving = false, currentSearch = '' } = controller ?? {};
  // Without saved views there is nothing to compare with, but a hidden column may hide records.
  const hiddenColumns = !controller && look.columns
    ? splitListColumns(look.columns.catalog.columns, look.columns.value).hidden.filter((column) => !column.hiddenByDefault)
    : [];
  const isChanged = controller ? controller.isChanged : hiddenColumns.length > 0;
  // The panel gives the focus back to the button once it is gone. A dialog opened before that would
  // lose the focus; opened after it, it keeps the focus and returns it to the button.
  const nextDialog = useRef<DialogState<F> | null>(null);
  const dialogView = 'view' in dialog ? dialog.view : null;
  const hasLook = Boolean(look.columns || look.density || look.scale || look.display?.length);
  const isDisplayBeside = !controller && Boolean(look.columns && look.display?.length);
  const isSplit = controller ? hasLook : isDisplayBeside;

  const closeDialog = () => setDialog({ kind: 'none' });
  const closeAnd = (run: () => void) => () => {
    setOpen(false);
    run();
  };
  const closeAndAsk = (next: DialogState<F>) => {
    nextDialog.current = next;
    setOpen(false);
  };

  const changedText = !controller
    ? t('listViews.columns.someHidden', 'Some columns are hidden')
    : activeView
      ? t('listViews.changed.view', 'Changed since this view was saved')
      : t('listViews.changed.default', 'Changed from the default view');
  const buttonText = controller
    ? activeView?.name ?? t('listViews.defaultView', 'Default view')
    : t('listViews.view', 'View');

  return (
    <>
      <Popover
        open={open}
        onOpenChange={(isOpen) => {
          if (isOpen) nextDialog.current = null;
          setOpen(isOpen);
        }}
      >
        <PopoverTrigger asChild>
          <Button
            id={`${id}-trigger`}
            type="button"
            variant="outline"
            className="flex max-w-[16rem] shrink-0 items-center gap-1.5"
            title={isChanged ? changedText : undefined}
          >
            <Settings2 className="h-4 w-4 shrink-0" />
            {isChanged && <span data-automation-id={`${id}-dirty-dot`} className={DOT} />}
            <span className="truncate">{buttonText}</span>
            <ChevronDown className="h-4 w-4 shrink-0 opacity-70" />
          </Button>
        </PopoverTrigger>
        <PopoverContent
          id={`${id}-content`}
          aria-labelledby={`${id}-trigger`}
          align="end"
          collisionPadding={8}
          // Focus the panel, not its first row: nothing is chosen yet.
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            (event.currentTarget as HTMLElement).focus();
          }}
          onCloseAutoFocus={() => {
            if (nextDialog.current) setDialog(nextDialog.current);
            nextDialog.current = null;
          }}
          className={`flex max-h-[var(--radix-popover-content-available-height)] max-w-[calc(100vw-1rem)] flex-col overflow-hidden p-0 ${isSplit ? 'w-[42.5rem]' : hasLook ? 'w-[25.5rem]' : 'w-80'}`}
        >
          {/* Side by side, each with its own scroll. In a narrow window one under the other, with one scroll. */}
          <div className={`min-h-0 flex-1 overflow-y-auto ${isSplit ? `sm:grid sm:grid-rows-[minmax(0,1fr)] sm:overflow-hidden ${controller ? 'sm:grid-cols-[17rem_minmax(0,1fr)]' : 'sm:grid-cols-[15rem_minmax(0,1fr)]'}` : ''}`}>
            {controller && (
              <div className={`pb-1 ${isSplit ? 'sm:min-h-0 sm:overflow-y-auto' : ''}`}>
                <ListViewMenuViews
                  id={id}
                  controller={controller}
                  defaults={defaults}
                  closeAnd={closeAnd}
                  onManage={(view) => closeAndAsk({ kind: 'manage', view })}
                  onDelete={(view) => closeAndAsk({ kind: 'delete', view })}
                />
              </div>
            )}
            {isDisplayBeside && (
              <div className="sm:min-h-0 sm:overflow-y-auto">
                <ListViewMenuLook id={id} display={look.display} />
              </div>
            )}
            {hasLook && (
              <div className={isSplit ? `border-t sm:min-h-0 sm:overflow-y-auto sm:border-l sm:border-t-0 ${MENU_LINE}` : undefined}>
                <ListViewMenuLook id={id} {...look} display={isDisplayBeside ? undefined : look.display} />
              </div>
            )}
          </div>
          {controller && (
            <div className={`shrink-0 border-t p-1 ${MENU_LINE}`}>
              {isChanged && (
                <p className={`flex items-center gap-2 px-2 py-1 text-xs ${MENU_MUTED}`} data-automation-id={`${id}-changed-note`}>
                  <span className={DOT} aria-hidden />
                  {changedText}
                </p>
              )}
              {(isChanged || controller.canSaveMigratedSettings) && activeView?.canEdit && (
                <Button
                  id={`${id}-save-changes-button`}
                  type="button"
                  variant="ghost"
                  size="sm"
                  className={MENU_ROW_BUTTON}
                  disabled={isSaving}
                  onClick={async () => {
                    if (await controller.saveChanges()) setOpen(false);
                  }}
                >
                  {t('listViews.actions.saveChangesTo', { defaultValue: 'Save changes to "{{name}}"', name: activeView.name })}
                </Button>
              )}
              <Button
                id={`${id}-save-as-new-button`}
                type="button"
                variant="ghost"
                size="sm"
                className={MENU_ROW_BUTTON}
                disabled={isSaving}
                onClick={() => closeAndAsk({ kind: 'create' })}
              >
                {t('listViews.actions.saveAsNew', 'Save as new view…')}
              </Button>
              {isChanged && (
                <Button
                  id={`${id}-discard-changes-button`}
                  type="button"
                  variant="ghost"
                  size="sm"
                  className={MENU_ROW_BUTTON}
                  disabled={isSaving}
                  onClick={closeAnd(controller.discardChanges)}
                >
                  {t('listViews.actions.discardChanges', 'Discard changes')}
                </Button>
              )}
              {currentSearch && (
                <p className={`px-2 py-1 text-xs ${MENU_MUTED}`} data-automation-id={`${id}-search-not-saved-note`}>
                  {t('listViews.searchNotSavedNote', 'Views do not keep your search text.')}
                </p>
              )}
            </div>
          )}
        </PopoverContent>
      </Popover>

      {controller && (
        <>
          <ListViewSaveDialog
            id={id}
            isOpen={dialog.kind === 'create' || dialog.kind === 'manage'}
            mode={dialog.kind === 'manage' ? 'manage' : 'create'}
            initialName={dialogView?.name ?? ''}
            initialVisibility={dialogView?.visibility ?? 'private'}
            canShare={controller.canShare}
            isCurrentlyShared={dialogView?.visibility === 'shared'}
            canDelete={dialogView?.canEdit}
            isSaving={isSaving}
            keeps={controller.keeps}
            currentSearch={currentSearch}
            onClose={closeDialog}
            onSubmit={(input) => (dialogView ? controller.updateView(dialogView.view_id, input) : controller.saveAsNew(input))}
            onDelete={dialogView ? () => setDialog({ kind: 'delete', view: dialogView }) : undefined}
          />

          <ConfirmationDialog
            id={`${id}-delete-dialog`}
            isOpen={dialog.kind === 'delete'}
            onClose={closeDialog}
            onConfirm={async () => {
              if (dialogView && await controller.deleteView(dialogView.view_id)) closeDialog();
            }}
            title={t('listViews.deleteDialog.title', 'Delete view')}
            message={dialogView
              ? (dialogView.visibility === 'shared'
                ? t('listViews.deleteDialog.messageShared', {
                  defaultValue: 'Delete "{{name}}"? It is shared, so it will disappear for everyone who uses it.',
                  name: dialogView.name,
                })
                : t('listViews.deleteDialog.message', { defaultValue: 'Delete "{{name}}"?', name: dialogView.name }))
              : ''}
            confirmLabel={t('listViews.actions.delete', 'Delete')}
            cancelLabel={t('actions.cancel', 'Cancel')}
            isConfirming={isSaving}
          />
        </>
      )}
    </>
  );
}
