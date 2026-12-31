'use client';

// server/src/components/ui/Dialog.tsx
import React, { ReactNode, useEffect, useState, useRef } from 'react';
import * as RadixDialog from '@radix-ui/react-dialog';
import { X } from 'lucide-react';
import * as VisuallyHidden from '@radix-ui/react-visually-hidden';
import { ReflectionParentContext } from '../ui-reflection/ReflectionParentContext';
import { ModalityContext, InsideDialogContext, useInsideDialog, useForceModal } from './ModalityContext';
import { useRadixEscapeOwner } from '../keyboard-shortcuts';
import { editorPopupOwnsEscape } from '../keyboard-shortcuts/editable';
import { DismissGuardProvider, useDismissGuard } from './DismissGuard';
import { DialogComponent, AutomationProps } from '../ui-reflection/types';
import { withDataAutomationId } from '../ui-reflection/withDataAutomationId';
import { useAutomationIdAndRegister } from '../ui-reflection/useAutomationIdAndRegister';
import { useTranslation } from '../lib/i18n/client';
import { cn } from '../lib/utils';
import { OverlayFormScope } from './FormContext';
import {
  OVERLAY_BODY,
  OVERLAY_CLOSE,
  OVERLAY_CLOSE_ALONE,
  OVERLAY_CLOSE_BESIDE_TITLE,
  OVERLAY_FOOTER,
  OVERLAY_FOOTER_IN_BODY,
  OVERLAY_LINE,
  OVERLAY_TITLE,
  OVERLAY_TITLE_BOX,
} from './overlayFrame';

/** `sections` is as wide as it takes for `FormSection` to stand in two columns. */
const DIALOG_WIDTH = { small: 'max-w-md', ordinary: 'max-w-3xl', sections: 'max-w-5xl' } as const;

function containsDialogDescription(node: ReactNode): boolean {
  if (node === null || node === undefined || typeof node === 'boolean') return false;

  if (Array.isArray(node)) {
    return node.some(containsDialogDescription);
  }

  if (!React.isValidElement(node)) return false;

  if (node.type === DialogDescription || node.type === RadixDialog.Description) return true;

  // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
  return containsDialogDescription((node.props as { children?: ReactNode } | null | undefined)?.children);
}

function containsDialogTitle(node: ReactNode): boolean {
  if (node === null || node === undefined || typeof node === 'boolean') return false;

  if (Array.isArray(node)) {
    return node.some(containsDialogTitle);
  }

  if (!React.isValidElement(node)) return false;

  if (node.type === DialogTitle || node.type === RadixDialog.Title) return true;

  // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
  return containsDialogTitle((node.props as { children?: ReactNode } | null | undefined)?.children);
}

function findFirstFocusable(root: HTMLElement | null): HTMLElement | null {
  if (!root) return null;

  const candidates = root.querySelectorAll<HTMLElement>(
    [
      'input:not([disabled])',
      'textarea:not([disabled])',
      'select:not([disabled])',
      'button:not([disabled])',
      '[href]',
      '[tabindex]:not([tabindex="-1"])',
      '[role="combobox"]:not([aria-disabled="true"])',
    ].join(','),
  );

  return Array.from(candidates).find((element) => {
    if (element.closest('[data-dialog-close-button="true"], [data-field-help]')) return false;
    if (element instanceof HTMLInputElement && element.type === 'hidden') return false;
    return true;
  }) ?? null;
}

interface DialogProps {
  isOpen: boolean;
  onClose: () => void;
  children: ReactNode;
  /**
   * By what the dialog holds: `small` for a confirmation or a prompt with up to about three short
   * controls, `ordinary` (the default) for a form, `sections` for one with several `FormSection`s.
   */
  width?: keyof typeof DIALOG_WIDTH;
  className?: string;
  contentClassName?: string;
  title?: string;
  /** Unique identifier for UI reflection system */
  id?: string;
  hideCloseButton?: boolean;
  onKeyDown?: (e: React.KeyboardEvent<HTMLDivElement>) => void;
  onOpenAutoFocus?: (event: Event) => void;
  /** Whether the dialog should be draggable */
  draggable?: boolean;
  /** Initial position (defaults to centered) */
  initialPosition?: { x?: number; y?: number };
  /** Whether to constrain dragging within viewport */
  constrainToViewport?: boolean;
  /** Allow content to overflow (for dialogs with dropdowns) */
  allowOverflow?: boolean;
  /** Disable focus trapping to allow interaction with portaled elements outside the dialog */
  disableFocusTrap?: boolean;
  /**
   * When this dialog is nested inside a Drawer or another Dialog, render it as a
   * true top-level modal (Radix portal, centered on the viewport) instead of the
   * inline variant that is confined to the parent panel. Large forms opened from a
   * focus-view Drawer use this so they are not squeezed into the panel. No effect
   * when the dialog is not nested.
   */
  forceModal?: boolean;
  /** Content rendered in a sticky footer below the scrollable body */
  footer?: ReactNode;
  /**
   * When true, every dismiss path (Escape, overlay click, the X button) asks
   * "Discard unsaved changes?" before calling `onClose`. Content rendered inside
   * the dialog can report the same state with `useRegisterDismissGuard`.
   */
  hasUnsavedChanges?: boolean;
}

export function Dialog({
  isOpen,
  onClose,
  children,
  width,
  className,
  contentClassName,
  title = '',
  id = 'dialog',
  hideCloseButton = false,
  onKeyDown,
  onOpenAutoFocus,
  draggable = true,
  initialPosition,
  constrainToViewport = false,
  allowOverflow = false,
  disableFocusTrap: disableFocusTrapProp = false,
  forceModal: forceModalProp = false,
  footer,
  hasUnsavedChanges = false,
}: DialogProps & AutomationProps): React.ReactElement {
  const { t } = useTranslation('common');
  // Auto-detect when this Dialog is nested inside a Drawer or another Dialog.
  const insideDialogContext = useInsideDialog();
  const inheritedForceModal = useForceModal();
  // `forceModal` only changes behaviour for nested dialogs: it opts out of the
  // inline nested rendering so the dialog pops to the viewport as a real modal.
  const forceModal = (forceModalProp || inheritedForceModal) && insideDialogContext;
  const isInsideDialog = insideDialogContext && !forceModal;
  const disableFocusTrap = forceModal ? false : disableFocusTrapProp;

  const { automationIdProps: updateDialog, updateMetadata } = useAutomationIdAndRegister<DialogComponent>({
    id: `${id}-dialog`,
    type: 'dialog',
    title,
    open: isOpen,
  });

  const dialogRef = useRef<HTMLDivElement>(null);
  const [pinnedSlot, setPinnedSlot] = useState<HTMLDivElement | null>(null);
  const restoreFocusRef = useRef<HTMLElement | null>(null);
  const preventCloseRef = useRef(false);
  const [position, setPosition] = useState({ x: 0, y: 0 });
  const [isDragging, setIsDragging] = useState(false);
  const [dragStart, setDragStart] = useState({ x: 0, y: 0 });
  const [dialogSize, setDialogSize] = useState({ width: 0, height: 0 });

  useRadixEscapeOwner(isOpen);

  const dismissGuard = useDismissGuard({ id, isOpen, onClose, hasUnsavedChanges });
  const requestClose = dismissGuard.requestClose;
  // Escape that arrives while an editor popup is open belongs to the popup. The
  // bubbling Escape handlers below run after the editor already closed it, so
  // the state is captured on the way down.
  const escapeOwnedByEditorPopupRef = useRef(false);

  useEffect(() => {
    if (isOpen) {
      restoreFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      return;
    }

    restoreFocusRef.current?.focus();
    restoreFocusRef.current = null;
  }, [isOpen]);

  // Prevent background scroll when dialog is open (non-nested only)
  useEffect(() => {
    if (typeof document === 'undefined' || isInsideDialog) return;

    if (isOpen) {
      const originalOverflow = document.body.style.overflow;
      const originalPaddingRight = document.body.style.paddingRight;

      // Account for potential layout shift when hiding the scrollbar
      const scrollbarWidth = window.innerWidth - document.documentElement.clientWidth;

      document.body.style.overflow = 'hidden';
      if (scrollbarWidth > 0) {
        document.body.style.paddingRight = `${scrollbarWidth}px`;
      }

      return () => {
        document.body.style.overflow = originalOverflow;
        document.body.style.paddingRight = originalPaddingRight;
      };
    }
  }, [isOpen, isInsideDialog]);

  // Update dialog metadata when props change
  useEffect(() => {
    updateMetadata({ open: isOpen, title });
  }, [ isOpen, title, updateMetadata, id ]);

  // Guard against the duplicated-heading pattern: a `title` prop plus a child DialogTitle
  useEffect(() => {
    if (process.env.NODE_ENV !== 'development' || !isOpen || !title) return;
    if (!containsDialogTitle(children)) return;

    console.warn(
      `[Dialog:${id}] renders both a "title" prop and a child DialogTitle — the heading will appear twice. Drop one of them.`
    );
  }, [isOpen, title, children, id]);

  // Reset position when dialog opens
  useEffect(() => {
    if (isOpen && !isInsideDialog) {
      if (initialPosition) {
        setPosition({
          x: initialPosition.x || 0,
          y: initialPosition.y || 0
        });
      } else {
        setPosition({ x: 0, y: 0 });
      }
    }
  }, [isOpen, initialPosition, isInsideDialog]);

  // Update dialog size for viewport constraints
  useEffect(() => {
    if (dialogRef.current && isOpen && !isInsideDialog) {
      const rect = dialogRef.current.getBoundingClientRect();
      setDialogSize({ width: rect.width, height: rect.height });
    }
  }, [isOpen, isInsideDialog]);

  // Auto-focus nested dialog content on open
  useEffect(() => {
    if (isInsideDialog && isOpen && dialogRef.current) {
      findFirstFocusable(dialogRef.current)?.focus();
    }
  }, [isInsideDialog, isOpen]);

  const submitDialogForm = (target: EventTarget) => {
    const dialog = dialogRef.current;
    if (!dialog || !(target instanceof HTMLElement) || target.closest('[role="dialog"]') !== dialog) return false;

    // Receipt and count rows are independent forms. Never guess a row.
    const forms = Array.from(dialog.querySelectorAll('form')).filter(
      (candidate) => candidate.closest('[role="dialog"]') === dialog,
    );
    const owner = target.closest('button, input, select, textarea');
    const form = (owner instanceof HTMLButtonElement || owner instanceof HTMLInputElement
      ? owner.form : target.closest('form')) ?? (forms.length === 1 ? forms[0] : null);
    if (!form || !forms.includes(form)) return false;

    if (typeof form.requestSubmit === 'function') {
      form.requestSubmit();
    } else {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    }
    return true;
  };

  const handleDialogKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    // A registered dialog shortcut may already have submitted during capture.
    if (e.defaultPrevented) return;
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && submitDialogForm(e.target)) {
      e.preventDefault();
      e.stopPropagation();
      return;
    }

    onKeyDown?.(e);
  };

  // Handle click outside for dialogs with disabled focus trap.
  // Use pointerdown + capture so we can reliably detect portaled content before it unmounts.
  // (Only needed for non-nested dialogs with explicit disableFocusTrap prop)
  useEffect(() => {
    if (!isOpen || !disableFocusTrap || isInsideDialog) return;

    // Track if a select dropdown was recently closed to prevent dialog from closing
    let selectCloseTimeout: NodeJS.Timeout | null = null;

    const handlePointerDownOutside = (e: PointerEvent) => {
      const target = e.target as HTMLElement | null;
      const path = (typeof e.composedPath === 'function' ? e.composedPath() : []) as EventTarget[];

      const isComboboxTrigger = (element: HTMLElement | null): boolean => {
        if (!element) return false;
        if (element.getAttribute('role') === 'combobox') return true;

        let current: HTMLElement | null = element;
        while (current && current !== document.body) {
          if (current.getAttribute('role') === 'combobox') return true;
          if (current.hasAttribute('data-radix-select-trigger')) return true;
          current = current.parentElement;
        }

        return path.some((node) => {
          if (!(node instanceof HTMLElement)) return false;
          return node.getAttribute('role') === 'combobox' || node.hasAttribute('data-radix-select-trigger');
        });
      };

      const hadOpenSelect = document.querySelector('[data-radix-select-content]') !== null;

      if (isComboboxTrigger(target)) {
        const trigger = path.find((node) => {
          if (!(node instanceof HTMLElement)) return false;
          return node.getAttribute('role') === 'combobox' || node.hasAttribute('data-radix-select-trigger');
        }) as HTMLElement | undefined;

        if (
          (target && dialogRef.current?.contains(target)) ||
          (trigger && (trigger.getAttribute('data-state') === 'open' || trigger.getAttribute('aria-expanded') === 'true') && hadOpenSelect)
        ) {
          preventCloseRef.current = true;
          if (selectCloseTimeout) clearTimeout(selectCloseTimeout);
          selectCloseTimeout = setTimeout(() => {
            preventCloseRef.current = false;
          }, 200);
          return;
        }
        return;
      }

      const selectJustClosedAttr = document.body.getAttribute('data-radix-select-just-closed') === 'true';

      const isInsideDialogRect = () => {
        if (!dialogRef.current) return false;
        const rect = dialogRef.current.getBoundingClientRect();
        return (
          e.clientX >= rect.left &&
          e.clientX <= rect.right &&
          e.clientY >= rect.top &&
          e.clientY <= rect.bottom
        );
      };

      if (preventCloseRef.current || selectJustClosedAttr || isInsideDialogRect()) {
        return;
      }

      if (target && dialogRef.current?.contains(target)) {
        return;
      }

      const openSelectContent = document.querySelector('[data-radix-select-content]');
      if (openSelectContent && dialogRef.current) {
        const isSelectRelated =
          (target && (
            target.closest('[data-radix-select-content]') !== null ||
            target.closest('[data-radix-select-viewport]') !== null
          )) ||
          path.some((node) => {
            if (!(node instanceof HTMLElement)) return false;
            return node.hasAttribute('data-radix-select-content') ||
                   node.hasAttribute('data-radix-select-viewport');
          });

        if (isSelectRelated) return;
      }

      const isInsidePortaledContent = path.some((node) => {
        if (!(node instanceof HTMLElement)) return false;

        if (node.hasAttribute('data-radix-portal')) return true;
        if (node.hasAttribute('data-radix-popper-content-wrapper')) return true;
        if (node.hasAttribute('data-radix-select-content')) return true;
        if (node.hasAttribute('data-radix-select-viewport')) return true;
        if (node.hasAttribute('data-radix-popover-content')) return true;
        if (node.hasAttribute('data-radix-dropdown-menu-content')) return true;
        if (node.hasAttribute('data-radix-menu-content')) return true;
        if (node.hasAttribute('data-radix-collection-item')) return true;
        if (node.hasAttribute('data-radix-dialog-content')) return true;
        if (node.hasAttribute('data-radix-dialog-overlay')) return true;

        const role = node.getAttribute('role');
        return role === 'listbox' || role === 'menu' || role === 'option' || role === 'dialog';
      });

      if (isInsidePortaledContent) return;

      requestClose();
    };

    const handleMouseDownOutside = (e: MouseEvent) => {
      handlePointerDownOutside(e as unknown as PointerEvent);
    };

    document.addEventListener('pointerdown', handlePointerDownOutside, true);
    document.addEventListener('mousedown', handleMouseDownOutside, true);

    return () => {
      document.removeEventListener('pointerdown', handlePointerDownOutside, true);
      document.removeEventListener('mousedown', handleMouseDownOutside, true);
      if (selectCloseTimeout) clearTimeout(selectCloseTimeout);
    };
  }, [isOpen, disableFocusTrap, isInsideDialog, requestClose]);

  const handleMouseDown = (e: React.MouseEvent<HTMLDivElement>) => {
    if (!draggable) return;

    // Prevent default to avoid text selection
    e.preventDefault();
    e.stopPropagation();

    setIsDragging(true);
    setDragStart({
      x: e.clientX - position.x,
      y: e.clientY - position.y
    });
  };

  const handleMouseMove = (e: MouseEvent) => {
    if (!isDragging || !draggable) return;

    // A button released outside the window never delivers mouseup, which used
    // to glue the dialog to the pointer: it kept moving under every later
    // mouse move, so no control inside it ever held still long enough to be
    // clicked. The first move with no button held ends the drag instead.
    if (e.buttons === 0) {
      setIsDragging(false);
      return;
    }

    const newX = e.clientX - dragStart.x;
    const newY = e.clientY - dragStart.y;

    setPosition({ x: newX, y: newY });
  };

  const handleMouseUp = () => {
    setIsDragging(false);
  };

  // Add global mouse event listeners for dragging
  useEffect(() => {
    // A dialog that is gone cannot be dragged; dropping the listeners with it
    // keeps a closed dialog from re-rendering on every mouse move.
    if (isDragging && !isOpen) {
      setIsDragging(false);
      return;
    }

    if (isDragging) {
      document.addEventListener('mousemove', handleMouseMove);
      document.addEventListener('mouseup', handleMouseUp);
      // Releasing over another window drops the mouseup entirely.
      window.addEventListener('blur', handleMouseUp);

      return () => {
        document.removeEventListener('mousemove', handleMouseMove);
        document.removeEventListener('mouseup', handleMouseUp);
        window.removeEventListener('blur', handleMouseUp);
      };
    }
  }, [isDragging, dragStart, isOpen]);

  const closeButtonClass = `${OVERLAY_CLOSE} ${title ? OVERLAY_CLOSE_BESIDE_TITLE : OVERLAY_CLOSE_ALONE}`;

  const widthClass = cn((width || !className) && DIALOG_WIDTH[width ?? 'ordinary'], className);

  // Stays in view while the body scrolls. A `Form` in the body puts its error box here.
  const pinned = <div ref={setPinnedSlot} className="max-h-[30vh] flex-shrink-0 overflow-y-auto" />;

  const dialogStyle: React.CSSProperties = {
    transform: `translate(calc(-50% + ${position.x}px), calc(-50% + ${position.y}px))`,
    cursor: isDragging ? 'move' : 'auto',
  };

  // ── Nested dialog rendering (inside a Drawer or another Dialog) ──
  // Renders inline (no Radix Portal) so the dialog stays within the parent's
  // FocusTrap scope, avoiding the infinite focus-fight crash.
  // Because the Drawer's Dialog.Content has `transform`, `position: fixed`
  // here acts like `position: absolute` relative to the Drawer panel — which
  // is exactly what we want: a centered overlay inside the Drawer.
  if (isInsideDialog) {
    if (!isOpen) return <></>;

    return (
      <div
        className="fixed inset-0 z-[70] flex items-center justify-center"
        onKeyDownCapture={(e) => {
          if (e.key === 'Escape') {
            escapeOwnedByEditorPopupRef.current = editorPopupOwnsEscape();
          }
        }}
        onKeyDown={(e) => {
          if (e.key === 'Escape' && !escapeOwnedByEditorPopupRef.current) {
            e.stopPropagation();
            requestClose();
          }
          handleDialogKeyDown(e);
        }}
      >
        {/* Overlay */}
        <div
          className="absolute inset-0 bg-black/60"
          onClick={requestClose}
        />
        {/* Dialog content */}
        <div
          ref={dialogRef}
          {...withDataAutomationId(updateDialog)}
          role="dialog"
          aria-modal="true"
          aria-label={title || t('dialogs.defaultTitle', { defaultValue: 'Dialog' })}
          tabIndex={-1}
          className={`relative bg-[rgb(var(--color-card))] rounded-lg shadow-lg border border-[rgb(var(--color-primary-200))] w-full ${widthClass} max-h-[90%] flex flex-col focus:outline-none`}
        >
          {/* Title bar */}
          {title ? (
            <div className={`${OVERLAY_TITLE_BOX} border-b ${OVERLAY_LINE} rounded-t-lg`}>
              <h2 className={`${OVERLAY_TITLE} select-none`}>{title}</h2>
            </div>
          ) : draggable ? (
            <div className="p-2 rounded-t-lg" />
          ) : null}
          {pinned}
          {/* Scrollable body */}
          <div
            className={`${OVERLAY_BODY} ${allowOverflow ? 'overflow-visible' : 'overflow-y-auto'} ${contentClassName || ''}`}
          >
            <DismissGuardProvider value={dismissGuard.registry}>
              <ReflectionParentContext.Provider value={updateDialog.id}>
                <InsideDialogContext.Provider value={true}>
                  <ModalityContext.Provider value={{ modal: false }}>
                    <OverlayFormScope pinnedSlot={pinnedSlot}>{children}</OverlayFormScope>
                  </ModalityContext.Provider>
                </InsideDialogContext.Provider>
              </ReflectionParentContext.Provider>
            </DismissGuardProvider>
          </div>
          {/* Sticky footer — rendered outside the scrollable body */}
          {footer && (
            <div className={`${OVERLAY_FOOTER} rounded-b-lg`}>
              {footer}
            </div>
          )}
          {/* Close button */}
          {!hideCloseButton && (
            <button
              onClick={requestClose}
              data-dialog-close-button="true"
              className={closeButtonClass}
              aria-label={t('actions.close', { defaultValue: 'Close' })}
            >
              <X className="h-4 w-4" />
            </button>
          )}
          <InsideDialogContext.Provider value={true}>
            {dismissGuard.confirmElement}
          </InsideDialogContext.Provider>
        </div>
      </div>
    );
  }

  // ── Normal (non-nested) dialog rendering via Radix ──

  const hasDescription = containsDialogDescription(children);

  return (
    <RadixDialog.Root
      open={isOpen}
      onOpenChange={(open) => {
        // Don't close if it's due to a select interaction
        if (!open && !disableFocusTrap && !preventCloseRef.current) {
          requestClose();
        }
        // Reset the flag after a brief moment
        if (!open && preventCloseRef.current) {
          setTimeout(() => {
            preventCloseRef.current = false;
          }, 0);
        }
      }}
      modal={!disableFocusTrap}
    >
      <RadixDialog.Portal>
        <RadixDialog.Overlay className="fixed inset-0 bg-black/50 z-50" />
        <RadixDialog.Content
          ref={dialogRef}
          {...withDataAutomationId(updateDialog)}
          {...(!hasDescription ? { 'aria-describedby': undefined } : {})}
          className={`fixed top-1/2 left-1/2 bg-[rgb(var(--color-card))] rounded-lg shadow-lg border border-[rgb(var(--color-primary-200))] w-full ${widthClass} z-50 max-h-[90vh] flex flex-col`}
          style={dialogStyle}
          onKeyDownCapture={(e) => {
            if (e.key === 'Escape') {
              escapeOwnedByEditorPopupRef.current = editorPopupOwnsEscape();
            }
          }}
          onKeyDown={(e) => {
            // Handle Escape key manually when focus trap is disabled
            if (disableFocusTrap && e.key === 'Escape' && !escapeOwnedByEditorPopupRef.current) {
              requestClose();
            }
            handleDialogKeyDown(e);
          }}
          onEscapeKeyDown={(event) => {
            // A nested dialog renders inline inside this content. Radix listens
            // for Escape on the document in the capture phase, so the nested
            // dialog cannot stop it — let it keep its own Escape instead.
            if (dialogRef.current?.querySelector('[role="dialog"]')) {
              event.preventDefault();
              return;
            }
            // Same for an open editor popup (slash menu, mentions, emoji): the
            // first Escape closes the popup, not the dialog and its text.
            if (editorPopupOwnsEscape()) {
              event.preventDefault();
            }
          }}
          onOpenAutoFocus={(event) => {
            if (onOpenAutoFocus) {
              onOpenAutoFocus(event);
              return;
            }

            const focusTarget = findFirstFocusable(dialogRef.current);
            if (focusTarget) {
              event.preventDefault();
              focusTarget.focus();
            }
          }}
          onInteractOutside={(e) => {
            // Prevent closing dialog when interacting with Radix Select components
            const target = e.target as HTMLElement;
            if (target) {
              // Check if click is on a combobox trigger
              if (target.getAttribute('role') === 'combobox' ||
                  target.closest('[role="combobox"]') !== null) {
                e.preventDefault();
                return;
              }
              // Check if click is inside select content (portal)
              if (target.closest('[data-radix-select-content]') !== null ||
                  target.closest('[data-radix-select-viewport]') !== null) {
                e.preventDefault();
                return;
              }
            }
            // When focus trap is disabled, we handle closing via our own mousedown listener
            if (disableFocusTrap) {
              e.preventDefault();
            }
          }}
        >
          {/* Drag handle area */}
          {(title || draggable) ? (
            <div
              data-drag-handle
              className={`${draggable ? 'cursor-move hover:bg-muted' : ''} ${title ? `${OVERLAY_TITLE_BOX} border-b ${OVERLAY_LINE}` : 'p-2'} rounded-t-lg transition-colors`}
              onMouseDown={handleMouseDown}
            >
              {title ? (
                <RadixDialog.Title className={`${OVERLAY_TITLE} select-none`}>{title}</RadixDialog.Title>
              ) : (
                <>
                  <VisuallyHidden.Root>
                    <RadixDialog.Title>{t('dialogs.defaultTitle', { defaultValue: 'Dialog' })}</RadixDialog.Title>
                  </VisuallyHidden.Root>
                  <div className="flex items-center justify-center">
                    <div className="w-12 h-1 bg-[rgb(var(--color-border-300))] rounded-full" /> {/* Visual drag indicator */}
                  </div>
                </>
              )}
            </div>
          ) : (
            <VisuallyHidden.Root>
              <RadixDialog.Title>{t('dialogs.defaultTitle', { defaultValue: 'Dialog' })}</RadixDialog.Title>
            </VisuallyHidden.Root>
          )}
          {pinned}
          <div
            className={`${OVERLAY_BODY} ${allowOverflow ? 'overflow-visible' : 'overflow-y-auto'} ${contentClassName || ''}`}
          >
            <DismissGuardProvider value={dismissGuard.registry}>
              <ReflectionParentContext.Provider value={updateDialog.id}>
                <InsideDialogContext.Provider value={true}>
                  <ModalityContext.Provider value={{ modal: !disableFocusTrap }}>
                    <OverlayFormScope pinnedSlot={pinnedSlot}>{children}</OverlayFormScope>
                  </ModalityContext.Provider>
                </InsideDialogContext.Provider>
              </ReflectionParentContext.Provider>
            </DismissGuardProvider>
          </div>
          {/* Sticky footer — rendered outside the scrollable body */}
          {footer && (
            <div className={`${OVERLAY_FOOTER} rounded-b-lg`}>
              {footer}
            </div>
          )}
          {!hideCloseButton && (
            disableFocusTrap ? (
              <button
                onClick={requestClose}
                data-dialog-close-button="true"
                className={closeButtonClass}
                aria-label={t('actions.close', { defaultValue: 'Close' })}
              >
                <X className="h-4 w-4" />
              </button>
            ) : (
              <RadixDialog.Close asChild>
                <button
                  data-dialog-close-button="true"
                  className={closeButtonClass}
                  aria-label={t('actions.close', { defaultValue: 'Close' })}
                >
                  <X className="h-4 w-4" />
                </button>
              </RadixDialog.Close>
            )
          )}
          <InsideDialogContext.Provider value={true}>
            {dismissGuard.confirmElement}
          </InsideDialogContext.Provider>
        </RadixDialog.Content>
      </RadixDialog.Portal>
    </RadixDialog.Root>
  );
}

export function DialogHeader({ children }: { children: ReactNode }): React.ReactElement {
  return <div className="mb-head">{children}</div>;
}

export function DialogTitle({ children }: { children: ReactNode }): React.ReactElement {
  return <RadixDialog.Title className={`${OVERLAY_TITLE} mb-title`}>{children}</RadixDialog.Title>;
}

export function DialogContent({ children, className }: { children: ReactNode; className?: string }): React.ReactElement {
  return <div className={className}>{children}</div>;
}

/**
 * The dialog's pinned button row for buttons that stand inside its content, such as in a `<form>` or a
 * step. It is the last thing in the content. Use the `footer` prop when the buttons can stand outside.
 */
export function DialogFooter({ children, className }: { children: ReactNode; className?: string }): React.ReactElement {
  return <div className={`mt-block flex flex-wrap justify-end gap-toolbar rounded-b-lg ${OVERLAY_FOOTER_IN_BODY} ${className || ''}`}>{children}</div>;
}

export const DialogTrigger = RadixDialog.Trigger;

export function DialogDescription({ children, className }: { children: ReactNode; className?: string }): React.ReactElement {
  return (
    <RadixDialog.Description className={className ?? 'text-sm text-muted-foreground mb-block'}>
      {children}
    </RadixDialog.Description>
  );
}
