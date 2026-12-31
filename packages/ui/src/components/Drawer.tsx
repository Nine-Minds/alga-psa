'use client';

// server/src/components/ui/Drawer.tsx
import React from 'react';
import { createPortal } from 'react-dom';
import * as Dialog from '@radix-ui/react-dialog';
import { X } from 'lucide-react';

import { useRegisterUIComponent } from "../ui-reflection/useRegisterUIComponent";
import { DrawerComponent, UIComponent, AutomationProps } from "../ui-reflection/types";
import { withDataAutomationId } from "../ui-reflection/withDataAutomationId";
import { InsideDialogContext, InsideDrawerContext, useInsideDialog, useInsideDrawer } from './ModalityContext';
import { useRadixEscapeOwner } from '../keyboard-shortcuts';
import { editorPopupOwnsEscape } from '../keyboard-shortcuts/editable';
import { DismissGuardProvider, useDismissGuard } from './DismissGuard';
import { useTranslation } from '../lib/i18n/client';
import {
  OVERLAY_BODY,
  OVERLAY_CLOSE,
  OVERLAY_CLOSE_ALONE,
  OVERLAY_CLOSE_BESIDE_TITLE,
  OVERLAY_FOOTER,
  OVERLAY_LINE,
  OVERLAY_TITLE,
  OVERLAY_TITLE_BOX,
} from './overlayFrame';

export interface DrawerProps {
  isOpen: boolean;
  onClose: () => void;
  children: React.ReactNode;
  /** Text of the title bar. Content that knows its own title renders a `DrawerHeader` instead. */
  title?: string;
  /** Controls at the start and the end of the title bar, such as back and forward. */
  barStart?: React.ReactNode;
  barEnd?: React.ReactNode;
  /** Action row pinned to the bottom of the panel, outside the scrollable body */
  footer?: React.ReactNode;
  isInDrawer?: boolean;
  /** Unique identifier for UI reflection system */
  id?: string;
  /** Child components for UI reflection */
  reflectionChildren?: UIComponent[];
  hideCloseButton?: boolean;
  closeButtonId?: string;
  drawerVariant?: string;
  /** Width of the drawer (e.g., '50vw', '50%', '600px'). Defaults to responsive fixed widths */
  width?: string;
  /**
   * When true, every dismiss path (Escape, overlay click, the X button) asks
   * "Discard unsaved changes?" before calling `onClose`. Content rendered inside
   * the drawer can report the same state with `useRegisterDismissGuard`.
   */
  hasUnsavedChanges?: boolean;
}

/** Where a `DrawerHeader` or a `DrawerBack` in the content puts itself. `undefined`: not in a drawer. */
const DrawerBarContext = React.createContext<
  { outlet: HTMLElement | null; backOutlet: HTMLElement | null; register: () => () => void } | undefined
>(undefined);

type DrawerComponentProps = DrawerProps & AutomationProps;

const Drawer = ({
  isOpen,
  onClose,
  children,
  title,
  barStart,
  barEnd,
  footer,
  isInDrawer = false,
  id,
  reflectionChildren,
  hideCloseButton = false,
  closeButtonId,
  drawerVariant,
  width,
  hasUnsavedChanges = false
}: DrawerComponentProps): React.ReactElement => {
  const { t } = useTranslation('common');
  const contentRef = React.useRef<HTMLDivElement | null>(null);
  const [barOutlet, setBarOutlet] = React.useState<HTMLElement | null>(null);
  const [backOutlet, setBackOutlet] = React.useState<HTMLElement | null>(null);
  const [headers, setHeaders] = React.useState(0);
  const bar = React.useMemo(
    () => ({
      outlet: barOutlet,
      backOutlet,
      register: () => {
        setHeaders((count) => count + 1);
        return () => setHeaders((count) => count - 1);
      },
    }),
    [barOutlet, backOutlet],
  );
  const hasBar = Boolean(title || barStart || barEnd) || headers > 0;

  useRadixEscapeOwner(isOpen);

  const dismissGuard = useDismissGuard({
    id: id || 'drawer',
    isOpen,
    onClose,
    hasUnsavedChanges,
    trackActive: true,
  });
  const requestClose = dismissGuard.requestClose;

  React.useEffect(() => {
    if (!isOpen) {
      return;
    }

    const handle = window.setTimeout(() => {
      contentRef.current?.focus();
    }, 0);

    return () => window.clearTimeout(handle);
  }, [isOpen]);

  // Determine width classes and styles based on width prop or default behavior
  const widthClasses = width
    ? '' // Use inline style when width is specified
    : `w-fit max-w-[60vw]`;

  const widthStyle = width
    ? { width: width, maxWidth: width }
    : undefined;

  // Detect when this Drawer is nested inside another Drawer or Dialog.
  // Two modal Radix Dialogs cause FocusScope conflicts, so the nested one
  // must use modal={false}.
  const isInsideDialog = useInsideDialog();

  // Always register drawer when mounted, but track open state
  const updateMetadata = useRegisterUIComponent<DrawerComponent>({
    type: 'drawer',
    id: id || '__skip_registration_drawer',
    open: isOpen,
    width: width || (isInDrawer ? '40%' : '50%'),
    children: reflectionChildren
  });

  return (
    <Dialog.Root modal={!isInsideDialog} open={isOpen} onOpenChange={(open) => {
      if (!open) requestClose(); // Ensure onClose is called when dialog is closed (after confirming discard of unsaved changes)
    }}>
      <Dialog.Portal>
        {/* In non-modal mode (nested inside another Dialog), Radix does not render
            Dialog.Overlay. We add a custom overlay to block interaction with content
            behind the drawer. The Radix overlay is kept for modal (non-nested) mode. */}
        {isInsideDialog ? (
          <div
            className={`fixed inset-0 bg-black/50 ${isInDrawer ? 'z-[60]' : 'z-50'}`}
            onClick={requestClose}
            aria-hidden="true"
          />
        ) : (
          <Dialog.Overlay
            className={`fixed inset-0 bg-black/50 transition-opacity duration-300 data-[state=closed]:opacity-0 data-[state=open]:opacity-100 ${isInDrawer ? 'z-[60]' : 'z-50'}`}
          />
        )}
        <Dialog.Content
          ref={contentRef}
          className={`fixed inset-y-0 right-0 ${widthClasses} bg-[rgb(var(--color-card))] shadow-lg focus:outline-none flex flex-col transform transition-all duration-300 ease-in-out will-change-transform data-[state=open]:translate-x-0 data-[state=closed]:translate-x-full data-[state=closed]:opacity-0 data-[state=open]:opacity-100 ${drawerVariant === 'document' ? 'ticket-document-drawer' : ''} ${isInDrawer ? 'z-[61]' : 'z-50'}`}
          style={isInsideDialog ? { ...widthStyle, pointerEvents: 'auto' } : widthStyle}
          onOpenAutoFocus={(e) => {
            // Prevent Radix from auto-focusing the first tabbable child element.
            // This avoids unwanted focus rings (e.g. on the avatar edit button) when
            // the drawer opens. The Dialog.Content itself receives focus instead
            // (styled with focus:outline-none).
            e.preventDefault();
          }}
          onCloseAutoFocus={(e) => e.preventDefault()}
          onEscapeKeyDown={(e) => {
            if (isInsideDialog) {
              e.stopPropagation();
            }
            // A nested dialog (including the discard confirmation) renders inline
            // inside this content, and Radix handles Escape on the document in the
            // capture phase — let that dialog keep its own Escape. An open editor
            // popup (slash menu, mentions, emoji) likewise owns the first Escape.
            if (contentRef.current?.querySelector('[role="dialog"]') || editorPopupOwnsEscape()) {
              e.preventDefault();
            }
          }}
          onInteractOutside={isInsideDialog ? (e) => e.preventDefault() : undefined}
        >
          {/* Visually hidden title for accessibility */}
          <Dialog.Title className="sr-only">
            {title || t('dialogs.contentTitle', { defaultValue: 'Dialog content' })}
          </Dialog.Title>
          <div className={hasBar ? `${OVERLAY_TITLE_BOX} flex shrink-0 items-center gap-toolbar border-b ${OVERLAY_LINE}` : 'hidden'}>
            {barStart}
            <div ref={setBackOutlet} className="contents" />
            {/* A header in the content knows more than the caller, so it takes the place of the title. */}
            {title && headers === 0 ? <h2 className={`${OVERLAY_TITLE} min-w-0 flex-1`}>{title}</h2> : null}
            <div ref={setBarOutlet} className={title && headers === 0 ? 'hidden' : 'min-w-0 flex-1'} />
            {barEnd}
          </div>
          <InsideDialogContext.Provider value={true}>
            <InsideDrawerContext.Provider value={true}>
              <DrawerBarContext.Provider value={bar}>
                {/* The one scroll area. Its height is definite, so content sized `h-full`
                    (e.g. a calendar) fills the panel exactly instead of overflowing it by the
                    padding. Without a title bar the content starts under the close button. */}
                <div className={`${OVERLAY_BODY} overflow-y-auto ${hasBar || hideCloseButton ? '' : 'pt-8'}`}>
                  <DismissGuardProvider value={dismissGuard.registry}>
                    {children}
                  </DismissGuardProvider>
                </div>
              </DrawerBarContext.Provider>
            </InsideDrawerContext.Provider>
          </InsideDialogContext.Provider>
          {/* Pinned footer — rendered outside the scrollable body */}
          {footer && <div className={OVERLAY_FOOTER}>{footer}</div>}
          {!hideCloseButton && (
            <button
              id={closeButtonId}
              type="button"
              className={`${OVERLAY_CLOSE} ${hasBar ? OVERLAY_CLOSE_BESIDE_TITLE : OVERLAY_CLOSE_ALONE}`}
              aria-label={t('actions.close', { defaultValue: 'Close' })}
              onClick={requestClose}
            >
              <X className="h-4 w-4" />
            </button>
          )}
          <InsideDialogContext.Provider value={true}>
            {dismissGuard.confirmElement}
          </InsideDialogContext.Provider>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
};

export interface DrawerHeaderProps {
  /** `BackNav` to the panel's own list, before the title. */
  back?: React.ReactNode;
  /** The record's logo or photo, before the title. */
  media?: React.ReactNode;
  title: React.ReactNode;
  /** Status beside the title. */
  badges?: React.ReactNode;
  /** Buttons at the right end of the bar, before the close button. */
  actions?: React.ReactNode;
  id?: string;
}

/**
 * The title of a panel that opens in a drawer. In a drawer it stands in the drawer's title bar,
 * which stays while the panel scrolls. Anywhere else, such as the same form on a page, it is a
 * plain heading row.
 */
export const DrawerHeader = ({ back, media, title, badges, actions, id }: DrawerHeaderProps): React.ReactElement | null => {
  const bar = React.useContext(DrawerBarContext);
  const register = bar?.register;
  React.useLayoutEffect(() => register?.(), [register]);

  const row = (
    <div className={`flex flex-wrap items-center justify-between gap-x-toolbar gap-y-label ${bar ? '' : 'mb-head'}`}>
      <div className="flex min-w-0 flex-wrap items-center gap-x-toolbar gap-y-label">
        {back}
        {media}
        <h2 id={id} className={`${OVERLAY_TITLE} min-w-0`}>{title}</h2>
        {badges}
      </div>
      {actions ? <div className="flex flex-wrap items-center gap-toolbar">{actions}</div> : null}
    </div>
  );
  if (!bar) return row;
  return bar.outlet ? createPortal(row, bar.outlet) : null;
};

/**
 * The way back for a panel that brings its own `DrawerHeader`, such as a ticket opened from a
 * notification: the step that opened it puts its `BackNav` into the title bar, before the title.
 */
export const DrawerBack = ({ children }: { children: React.ReactNode }): React.ReactElement | null => {
  const bar = React.useContext(DrawerBarContext);
  if (!bar) return <>{children}</>;
  return bar.backOutlet ? createPortal(children, bar.backOutlet) : null;
};

export interface DrawerFooterProps {
  children: React.ReactNode;
  className?: string;
}

/**
 * Trailing action row for drawer content. Inside a drawer it is the drawer's pinned button row:
 * as wide as the panel, at its bottom edge, so Save stays reachable without scrolling. Anywhere
 * else (e.g. the same form rendered in a wizard) it renders as a plain trailing row.
 *
 * The scroll area carries the padding, and a sticky box stops at that padding, so the row is offset
 * by it (`-bottom-dialog-y`): content must not show under the row. A scroll area inside a panel that
 * holds this row needs the same padding. The margin is important because a `space-y-*` parent resets it.
 */
export const DrawerFooter = ({ children, className }: DrawerFooterProps): React.ReactElement => {
  const insideDrawer = useInsideDrawer();

  return (
    <div
      className={`mt-block flex flex-wrap justify-end gap-toolbar ${insideDrawer ? `sticky -bottom-dialog-y z-10 -mx-dialog-x !-mb-dialog-y border-t ${OVERLAY_LINE} bg-[rgb(var(--color-card))] px-dialog-x py-dialog-y` : ''} ${className || ''}`}
    >
      {children}
    </div>
  );
};

export default Drawer;
