'use client';

/**
 * Form Studio: the full-screen, three-pane builder for a designed form.
 *
 * Left: "Add" (the palette, grouped by purpose) and "Outline" (the form as a tree).
 * Centre: the real portal renderer as canvas, with two modes — Edit, and Try it, where the form
 * runs live so the author can type answers and watch rules and validation respond.
 * Right: the inspector, where required-ness, validation and visibility are always visible.
 *
 * Every edit is local. One debounced save writes the whole schema through the host's
 * `persist`; the old per-field round trips are gone from the UI. Everything a feature owns —
 * where a schema is stored, whether it can be published, which palette entries it offers, which
 * elements the author may not remove — arrives on the `FormBuilderHost`, so service requests and
 * surveys share one designer instead of one of them bending the other's assumptions.
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import {
  DndContext,
  PointerSensor,
  closestCenter,
  useDraggable,
  useSensor,
  useSensors,
  type DragEndEvent,
  type DragStartEvent,
} from '@dnd-kit/core';
import {
  AlignLeft,
  ArrowLeft,
  Calendar,
  CalendarClock,
  CheckSquare,
  ChevronDownSquare,
  CircleDot,
  Hash,
  Info,
  Laptop,
  Link as LinkIcon,
  ListChecks,
  Mail,
  Minus,
  Monitor,
  Paperclip,
  Phone,
  Redo2,
  Rows3,
  Settings,
  Smartphone,
  Square,
  Star,
  TextQuote,
  Type,
  Undo2,
  Users,
  X,
  type LucideIcon,
} from 'lucide-react';

const PALETTE_ICON_MAP: Record<string, LucideIcon> = {
  AlignLeft,
  Calendar,
  CalendarClock,
  CheckSquare,
  ChevronDownSquare,
  CircleDot,
  Hash,
  Info,
  Laptop,
  Link: LinkIcon,
  ListChecks,
  Mail,
  Minus,
  Paperclip,
  Phone,
  Rows3,
  Square,
  Star,
  TextQuote,
  Type,
  Users,
};
import { toast } from 'react-hot-toast';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { Button } from '@alga-psa/ui/components/Button';
import {
  DesignerFocusToggle,
  DesignerPalette,
  DesignerPaletteTile,
  DesignerSaveStatus,
  DesignerShell,
  clearDesignerDraftBackup,
  getDesignerSaveState,
  groupDesignerPaletteItemsByCategory,
  matchesDesignerPaletteQuery,
  readDesignerDraftBackup,
  readStoredDesignerSidebarWidth,
  shouldOfferDesignerDraftBackup,
  storeDesignerSidebarWidth,
  writeDesignerDraftBackup,
  type DesignerDraftBackup,
} from '@alga-psa/ui/components/designer';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import type { FieldTypeKey, FieldValidationIssue } from '@alga-psa/ui/form-fields';
import {
  collectElementVisibilityRules,
  collectFormFieldIssues,
  computeVisibleFieldKeys,
  normalizeBasicFormSchema,
  parseVisibilityRules,
  type BasicFormField,
} from '@alga-psa/forms';
import { FormRenderer } from '../FormRenderer';
import { hostConstraintsFor, hostPaletteEntries, type FormBuilderHost } from './host';
import { FormBuilderNamespaceContext } from './i18n';
import { useFeatureFlag } from '@alga-psa/ui/hooks/useFeatureFlag';
import { ratingDefaultLabelFrom } from './ratingDefaultLabels';
import { FormBuilderCanvas } from './FormBuilderCanvas';
import { FormBuilderInspector } from './FormBuilderInspector';
import { FormBuilderOutline } from './FormBuilderOutline';
import { FormBuilderTemplateGallery } from './FormBuilderTemplateGallery';
import {
  FORM_PALETTE_CATEGORY_ORDER,
  FORM_PALETTE_ENTRIES,
  buildPaletteElement,
} from './formBuilderPalette';
import { buildFormBuilderTemplates } from './formBuilderTemplates';
import {
  buildTryItValues,
  canRedo,
  canUndo,
  createFormBuilderState,
  deleteElement,
  duplicateElement,
  findElement,
  getDocument,
  indexOfElement,
  insertElement,
  moveElement,
  nudgeElement,
  redo,
  elementKeyRenameIssue,
  renameElementKey,
  slugifyElementKey,
  replaceDocument,
  selectElement,
  undo,
  updateElement,
  updateSettings,
  type FormBuilderDocument,
} from './formBuilderState';

const SAVE_DEBOUNCE_MS = 900;
/**
 * Narrower than this, the palette, the inspector and the canvas cannot all be useful at once:
 * at 1280 px with the app sidebar open the canvas is about 284 px wide with the palette open.
 * The palette therefore starts out of the way and comes back when the builder gets the width,
 * including on entering focus mode — until the author says otherwise.
 */
const PALETTE_AUTO_COLLAPSE_WIDTH = 1100;
/** Shorter than the save, so an interrupted edit is on disk before the save would clear it. */
const BACKUP_DEBOUNCE_MS = 500;
const LEFT_TAB_STORAGE_KEY = 'alga.formBuilder.leftTab';
/** Where the service-request builder kept it before the engine was shared. */
const LEGACY_LEFT_TAB_STORAGE_KEY = 'alga.serviceRequestFormBuilder.leftTab';
/** How long a success notice stays before it clears itself. Errors wait for the author. */
const NOTICE_DISMISS_MS = 6000;

export interface FormBuilderProps {
  host: FormBuilderHost;
  /** Identifies this form's draft backup; the host's own record id. */
  documentId: string;
  /** Shown beside the back arrow. */
  documentName: string;
  initialSchema: Record<string, unknown>;
  /**
   * Elements as opened, when the host rewrites them once on the way in (service
   * requests adopt an EE provider's legacy visibility rules this way). The keys
   * it could not adopt are flagged in the inspector.
   */
  adopted?: { elements: BasicFormField[]; unadoptedRuleKeys?: ReadonlySet<string> };
  /** Rules the host evaluates outside the schema, so Try it behaves like the real form. */
  externalVisibilityConfig?: Record<string, unknown>;
}

const NO_TOKENS: ReadonlySet<string> = new Set();

type LeftTab = 'add' | 'outline';

// Each state is its own class string so a foreground token never sits beside the background
// of the other state — that pairing is what the theme contrast contract measures.
const MODE_BUTTON_BASE = 'whitespace-nowrap px-2.5 py-1 text-xs';
const MODE_BUTTON_ON = `${MODE_BUTTON_BASE} bg-[rgb(var(--color-primary-500))] text-white`;
const MODE_BUTTON_OFF = `${MODE_BUTTON_BASE} text-[rgb(var(--color-text-700))]`;
const modeButtonClass = (active: boolean) => (active ? MODE_BUTTON_ON : MODE_BUTTON_OFF);

export function FormBuilder({
  host,
  documentId,
  documentName,
  initialSchema,
  adopted,
  externalVisibilityConfig,
}: FormBuilderProps): React.ReactElement {
  const { t } = useTranslation(host.i18nNamespace);
  const storageNamespace = host.storageNamespace;
  const tokenKeys = host.tokenKeys ?? NO_TOKENS;

  const initialDocument = useMemo<FormBuilderDocument>(() => {
    const normalized = normalizeBasicFormSchema(initialSchema);
    return { elements: adopted?.elements ?? normalized.fields, settings: normalized.settings ?? {} };
  }, [initialSchema, adopted]);

  const [state, setState] = useState(() => createFormBuilderState(initialDocument));
  // The baseline is the document as opened, adopted conditions and all: merely opening a
  // definition is not an edit, and must not autosave or arm the unload prompt on its own. The
  // config copy of an adopted rule goes with the first real save, so until then the one rule
  // still lives in exactly one place and the form behaves as it always did.
  const [savedDocument, setSavedDocument] = useState<FormBuilderDocument>(initialDocument);
  const [isSaving, setIsSaving] = useState(false);
  const [lastSavedAt, setLastSavedAt] = useState<number | null>(null);
  const [mode, setMode] = useState<'edit' | 'try'>('edit');
  const [previewWidth, setPreviewWidth] = useState<'desktop' | 'mobile'>('desktop');
  const [leftTab, setLeftTab] = useState<LeftTab>('add');
  const [paletteSearch, setPaletteSearch] = useState('');
  const [insertIndex, setInsertIndex] = useState<number | null>(null);
  const [renamingKey, setRenamingKey] = useState<string | null>(null);
  const [showFormSettings, setShowFormSettings] = useState(false);
  // "Start blank" is a template that adds nothing, so it has to put the gallery away itself;
  // otherwise the canvas is still empty and the gallery simply draws itself again.
  const [isGalleryDismissed, setIsGalleryDismissed] = useState(false);
  const [inspectorWidth, setInspectorWidth] = useState(420);
  const [isLeftPaneCollapsed, setIsLeftPaneCollapsed] = useState(false);
  // Once the author has collapsed or expanded the palette by hand, the width rule stops
  // second-guessing them for the rest of the visit.
  const paletteChosenByAuthor = useRef(false);
  const builderRef = useRef<HTMLDivElement>(null);
  const [draggingPaletteType, setDraggingPaletteType] = useState<FieldTypeKey | null>(null);
  const [tryValues, setTryValues] = useState<Record<string, unknown>>({});
  const [tryErrors, setTryErrors] = useState<Record<string, string>>({});
  const [isPublishing, setIsPublishing] = useState(false);
  // The builder answers in a banner under its own toolbar, not in a floating toast: a toast
  // pinned to the top right of the window lands on Edit / Try it and Publish at 1280 px and
  // swallows the clicks meant for them.
  // `detail` carries wording this screen does not own — a publish-validation line, a thrown
  // message — so `message` can always be the localized sentence and the specifics still show.
  // LEVERAGE: pattern service-request-publish-validation — validateServiceRequestDefinitionForPublish
  // (and validateBasicFormSchema under it) returns assembled English, as it does for the
  // definition page; converting it to issue codes with parameters would let both screens
  // localize the specifics the way the portal already localizes detail.validation.*.
  const [notice, setNotice] = useState<{
    tone: 'success' | 'error';
    message: string;
    detail?: string;
  } | null>(null);

  useEffect(() => {
    if (notice?.tone !== 'success') return;
    const timer = setTimeout(() => setNotice(null), NOTICE_DISMISS_MS);
    return () => clearTimeout(timer);
  }, [notice]);

  const document = getDocument(state);
  const selected = findElement(document, state.selectedKey);
  const templates = useMemo(() => buildFormBuilderTemplates(t), [t]);

  // The author's last tab wins, except that an empty form always opens on "Add".
  useEffect(() => {
    if (initialDocument.elements.length === 0) {
      setLeftTab('add');
      return;
    }
    try {
      const stored =
        window.localStorage.getItem(LEFT_TAB_STORAGE_KEY)
        ?? window.localStorage.getItem(LEGACY_LEFT_TAB_STORAGE_KEY);
      if (stored === 'add' || stored === 'outline') setLeftTab(stored);
    } catch {
      // Storage unavailable: the default tab is fine.
    }
  }, [initialDocument.elements.length]);

  useEffect(() => {
    setInspectorWidth(readStoredDesignerSidebarWidth(storageNamespace));
  }, []);

  // The builder's own width, not the window's: the app sidebar and focus mode both change it.
  useEffect(() => {
    const node = builderRef.current;
    if (!node) return;
    const applyWidth = (width: number) => {
      if (paletteChosenByAuthor.current || width === 0) return;
      setIsLeftPaneCollapsed(width < PALETTE_AUTO_COLLAPSE_WIDTH);
    };
    applyWidth(node.getBoundingClientRect().width);
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver((entries) => {
      for (const entry of entries) applyWidth(entry.contentRect.width);
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  const isDirty = useMemo(
    () => JSON.stringify(document) !== JSON.stringify(savedDocument),
    [document, savedDocument]
  );

  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const unadoptedRuleKeys = adopted?.unadoptedRuleKeys ?? NO_TOKENS;
  const save = useCallback(
    async (next: FormBuilderDocument) => {
      setIsSaving(true);
      try {
        await host.persist(next);
        setSavedDocument(next);
        setLastSavedAt(Date.now());
        clearDesignerDraftBackup(storageNamespace, documentId);
      } catch (error) {
        console.error('Failed to save form schema', error);
        // The host's refusal names which rule the document broke; the generic
        // sentence alone leaves the author with nothing to act on.
        setNotice({
          tone: 'error',
          message: t('formBuilder.messages.saveFailed'),
          detail: error instanceof Error && error.message ? error.message : undefined,
        });
      } finally {
        setIsSaving(false);
      }
    },
    [host, storageNamespace, documentId, t]
  );

  // The timer is armed by an edit, never by an unrelated re-render: a render that does not
  // change the draft must not push the save further away.
  const saveRef = useRef(save);
  saveRef.current = save;
  // What a flush would write. Read by the unmount path, which must not depend on the render
  // that armed the timer still being the current one.
  const pendingRef = useRef<FormBuilderDocument | null>(null);
  useEffect(() => {
    if (!isDirty) {
      pendingRef.current = null;
      return;
    }
    pendingRef.current = document;
    if (saveTimer.current) clearTimeout(saveTimer.current);
    saveTimer.current = setTimeout(() => {
      void saveRef.current(document);
    }, SAVE_DEBOUNCE_MS);
    return () => {
      if (saveTimer.current) clearTimeout(saveTimer.current);
    };
  }, [document, isDirty]);

  /** Writes a pending edit immediately instead of waiting out the debounce. */
  const flushPendingSave = useCallback(() => {
    if (saveTimer.current) {
      clearTimeout(saveTimer.current);
      saveTimer.current = null;
    }
    const pending = pendingRef.current;
    if (!pending) return;
    pendingRef.current = null;
    void saveRef.current(pending);
  }, []);

  // The back link is a client-side navigation, which unmounts the builder without ever firing
  // `beforeunload`: without this, the last edit inside the debounce window is simply lost.
  const flushRef = useRef(flushPendingSave);
  flushRef.current = flushPendingSave;
  useEffect(() => () => flushRef.current(), []);

  // A browser-local copy of the unsaved draft, kept shortly after every edit the way the
  // workflow designer keeps one: a crash, a lost session or a closed tab then has something to
  // offer back. It is written ahead of the server save, and the save is what clears it.
  useEffect(() => {
    if (!isDirty) return;
    const timer = setTimeout(() => {
      writeDesignerDraftBackup(storageNamespace, documentId, {
        definition: document,
        baseDefinition: savedDocument,
        savedAt: new Date().toISOString(),
      });
    }, BACKUP_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [document, savedDocument, isDirty, storageNamespace, documentId]);

  // A real unload cannot wait for a round trip, so the browser asks first and the edits made
  // inside the backup debounce are written straight away.
  useEffect(() => {
    if (!isDirty) return;
    const handler = (event: BeforeUnloadEvent) => {
      writeDesignerDraftBackup(storageNamespace, documentId, {
        definition: pendingRef.current ?? document,
        baseDefinition: savedDocument,
        savedAt: new Date().toISOString(),
      });
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', handler);
    return () => window.removeEventListener('beforeunload', handler);
  }, [isDirty, storageNamespace, documentId, document, savedDocument]);

  // An interrupted edit is offered back once, and only when the saved draft has not moved on
  // since the backup was taken.
  const [backup, setBackup] = useState<DesignerDraftBackup<FormBuilderDocument> | null>(null);
  useEffect(() => {
    const stored = readDesignerDraftBackup<FormBuilderDocument>(storageNamespace, documentId);
    if (
      shouldOfferDesignerDraftBackup(stored, savedDocument, (left, right) =>
        JSON.stringify(left) === JSON.stringify(right)
      )
    ) {
      setBackup(stored);
    } else if (stored) {
      clearDesignerDraftBackup(storageNamespace, documentId);
    }
    // Offered once, on open: a later save is what clears it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [storageNamespace, documentId]);

  // S41 / F065: the Equipment field type is offered only while `asset-checkout` is on. A form that
  // already holds one keeps rendering and editing it; the flag only controls adding more.
  const assetCheckoutFlagState = useFeatureFlag('asset-checkout', { defaultValue: false });
  const assetCheckoutEnabled = !assetCheckoutFlagState.loading && assetCheckoutFlagState.enabled;
  const hostPalette = host.paletteEntries ?? FORM_PALETTE_ENTRIES;
  const paletteEntries = useMemo(
    () => (assetCheckoutEnabled ? hostPalette : hostPalette.filter((entry) => entry.id !== 'equipment')),
    [assetCheckoutEnabled, hostPalette]
  );
  // An entry the host will not accept a second of is not offered a second time:
  // adding it would only produce a document every save refuses.
  const offeredPaletteEntries = useMemo(
    () => hostPaletteEntries(host, paletteEntries, document.elements),
    [host, paletteEntries, document.elements]
  );
  const paletteItems = useMemo(
    () =>
      offeredPaletteEntries.map((entry) => ({
        ...entry,
        label: t(`editor.form.types.${entry.id}`, { defaultValue: entry.id }),
        description: t(`formBuilder.types.${entry.id}.description`, { defaultValue: '' }),
        category: entry.category,
      })),
    [offeredPaletteEntries, t]
  );

  const groupedPaletteItems = useMemo(() => {
    const query = paletteSearch.trim();
    const matching = query
      ? paletteItems.filter((item) =>
          matchesDesignerPaletteQuery(`${item.label} ${item.description} ${item.id}`, query)
        )
      : paletteItems;
    return groupDesignerPaletteItemsByCategory(matching, FORM_PALETTE_CATEGORY_ORDER);
  }, [paletteItems, paletteSearch]);

  const resolveInsertIndex = useCallback((): number => {
    if (insertIndex !== null) return insertIndex;
    const selectedIndex = indexOfElement(document, state.selectedKey);
    return selectedIndex >= 0 ? selectedIndex + 1 : document.elements.length;
  }, [document, insertIndex, state.selectedKey]);

  // A new rating element arrives with its scores already worded in the
  // author's language; English is only the fallback for a missing key.
  const ratingDefaultLabel = useMemo(() => ratingDefaultLabelFrom(t), [t]);

  const addElement = useCallback(
    (type: FieldTypeKey, at?: number) => {
      const element = buildPaletteElement(
        type,
        t(`editor.form.types.${type}`, { defaultValue: type }),
        {
          optionOne: t('formBuilder.inspector.newChoice', { index: 1 }),
          optionTwo: t('formBuilder.inspector.newChoice', { index: 2 }),
          ratingDefaultLabel,
        }
      );
      setState((previous) => insertElement(previous, element, at ?? resolveInsertIndex()));
      setInsertIndex(null);
      setShowFormSettings(false);
    },
    [ratingDefaultLabel, resolveInsertIndex, t]
  );

  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 5 } }));

  const handleDragStart = (event: DragStartEvent) => {
    const id = String(event.active.id);
    if (id.startsWith('palette:')) {
      setDraggingPaletteType(id.slice('palette:'.length) as FieldTypeKey);
    }
  };

  const handleDragEnd = (event: DragEndEvent) => {
    setDraggingPaletteType(null);
    const { active, over } = event;
    if (!over) return;
    const activeId = String(active.id);
    const overData = over.data.current as { kind?: string; index?: number } | undefined;

    if (activeId.startsWith('palette:')) {
      const type = activeId.slice('palette:'.length) as FieldTypeKey;
      addElement(type, overData?.kind === 'insert' ? overData.index : undefined);
      return;
    }

    const elementKey = (active.data.current as { elementKey?: string } | undefined)?.elementKey;
    if (!elementKey || overData?.kind !== 'insert' || typeof overData.index !== 'number') return;
    const fromIndex = indexOfElement(document, elementKey);
    // Dropping into the gap after the element itself is a no-op, not a shuffle.
    const toIndex = overData.index > fromIndex ? overData.index - 1 : overData.index;
    if (toIndex !== fromIndex) {
      setState((previous) => moveElement(previous, elementKey, toIndex));
    }
  };

  // Publishing snapshots what is stored, so a pending edit is written first.
  const publish = async () => {
    if (!host.publish) return;
    setIsPublishing(true);
    try {
      if (saveTimer.current) {
        clearTimeout(saveTimer.current);
        saveTimer.current = null;
      }
      if (isDirty) {
        await save(document);
      }
      const validation = await host.publish.validate();
      const errors = validation?.errors ?? [];
      if (errors.length > 0) {
        setNotice({
          tone: 'error',
          message: host.publish.blockedMessage ?? t('formBuilder.messages.publishBlocked'),
          detail: errors[0],
        });
        return;
      }
      await host.publish.run();
      setNotice({ tone: 'success', message: t('formBuilder.messages.published') });
    } catch (error) {
      console.error('Failed to publish form', error);
      setNotice({
        tone: 'error',
        message: t('formBuilder.messages.publishFailed'),
        detail: error instanceof Error && error.message ? error.message : undefined,
      });
    } finally {
      setIsPublishing(false);
    }
  };

  // Try it: the same evaluator and validator the portal runs, on the draft as it stands.
  const visibilityRules = useMemo(
    () => [
      ...collectElementVisibilityRules(document.elements),
      ...(externalVisibilityConfig ? (parseVisibilityRules(externalVisibilityConfig) ?? []) : []),
    ],
    [document.elements, externalVisibilityConfig]
  );
  const tryVisibleKeys = useMemo(() => {
    if (mode !== 'try' || visibilityRules.length === 0) return null;
    return new Set(
      computeVisibleFieldKeys(document.elements, visibilityRules, tryValues, {
        requesterUserId: 'preview-user',
        clientId: 'preview-client',
        contactId: null,
      })
    );
  }, [document.elements, mode, tryValues, visibilityRules]);

  const describeIssue = (issue: FieldValidationIssue): string => {
    if (issue.rule === 'required') return t('formBuilder.tryIt.required');
    if (issue.customMessage) return issue.customMessage;
    return t(`formBuilder.tryIt.validation.${issue.rule}`, {
      defaultValue: t('formBuilder.tryIt.invalid'),
      ...(issue.params ?? {}),
    });
  };

  const enterTryIt = () => {
    setTryValues(buildTryItValues(document));
    setTryErrors({});
    setMode('try');
  };

  const checkTryIt = () => {
    // Try it has no form post, so a picked upload is known only by the names the control
    // reported; without this a required upload could never be satisfied here.
    const fieldKeysWithFiles = new Set(
      document.elements
        .filter(
          (element) =>
            element.type === 'file-upload' &&
            Array.isArray(tryValues[element.key]) &&
            (tryValues[element.key] as unknown[]).length > 0
        )
        .map((element) => element.key)
    );
    const issues = collectFormFieldIssues({
      fields: document.elements,
      values: tryValues,
      visibleFieldKeys: tryVisibleKeys,
      fieldKeysWithFiles,
    });
    setTryErrors(
      Object.fromEntries(issues.map((entry) => [entry.fieldKey, describeIssue(entry.issue)]))
    );
    if (issues.length === 0) {
      setNotice({ tone: 'success', message: t('formBuilder.tryIt.allGood') });
    }
  };

  // Undo / redo and keyboard reordering, while focus is not in a text field.
  useEffect(() => {
    const handler = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      const isTyping =
        !!target &&
        (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable);
      const meta = event.metaKey || event.ctrlKey;

      if (meta && event.key.toLowerCase() === 'z') {
        event.preventDefault();
        setState((previous) => (event.shiftKey ? redo(previous) : undo(previous)));
        return;
      }
      if (isTyping || !state.selectedKey) return;
      if (event.altKey && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) {
        event.preventDefault();
        setState((previous) =>
          nudgeElement(previous, state.selectedKey!, event.key === 'ArrowUp' ? -1 : 1)
        );
      }
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [state.selectedKey]);

  const selectKey = (key: string | null) => {
    setState((previous) => selectElement(previous, key));
    if (key) setShowFormSettings(false);
  };

  const switchTab = (tab: LeftTab) => {
    setLeftTab(tab);
    try {
      window.localStorage.setItem(LEFT_TAB_STORAGE_KEY, tab);
    } catch {
      // Storage unavailable: the tab just isn't remembered.
    }
  };

  const precedingElements = useMemo(() => {
    const index = indexOfElement(document, state.selectedKey);
    return index > 0 ? document.elements.slice(0, index) : [];
  }, [document, state.selectedKey]);

  const rendererLabels = {
    selectPlaceholder: t('editor.form.selectOption'),
    datePlaceholder: t('formBuilder.canvas.datePlaceholder'),
    unsupportedField: t('formBuilder.canvas.unsupportedField'),
  };

  const tabButton = (tab: LeftTab, label: string) => (
    <button
      id={`service-request-form-builder-tab-${tab}`}
      type="button"
      role="tab"
      aria-selected={leftTab === tab}
      onClick={() => switchTab(tab)}
      className={`flex-1 border-b-2 px-3 py-2 text-xs font-medium transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-[rgb(var(--color-primary-400))] ${
        leftTab === tab
          ? 'border-[rgb(var(--color-primary-500))] text-[rgb(var(--color-text-900))]'
          : 'border-transparent text-[rgb(var(--color-text-600))] hover:text-[rgb(var(--color-text-900))]'
      }`}
    >
      {label}
    </button>
  );

  const leftPaneHeader = (
    <div role="tablist" aria-label={t('formBuilder.leftPane.label')} className="flex border-b">
      {tabButton('add', t('formBuilder.leftPane.add'))}
      {tabButton('outline', t('formBuilder.leftPane.outline'))}
    </div>
  );

  const leftPane =
    mode === 'try' ? null : (
      <DesignerPalette
        i18nNamespace="msp/service-requests"
        idPrefix="service-request-form-builder"
        visible
        className="h-full"
        maxHeightClassName="max-h-full"
        isCollapsed={isLeftPaneCollapsed}
        onToggleCollapse={() => {
          paletteChosenByAuthor.current = true;
          setIsLeftPaneCollapsed((previous) => !previous);
        }}
        search={paletteSearch}
        onSearchChange={setPaletteSearch}
        registryError={false}
        draggingFromPalette={draggingPaletteType !== null}
        groupedPaletteItems={leftTab === 'add' ? groupedPaletteItems : {}}
        header={isLeftPaneCollapsed ? null : leftPaneHeader}
        insertionHint={
          insertIndex !== null ? t('formBuilder.leftPane.insertionHint') : undefined
        }
        renderItem={(item) => (
          <PaletteTile
            key={item.id}
            id={item.id}
            label={item.label}
            description={item.description}
            icon={item.icon}
            onClick={() => addElement(item.id)}
          />
        )}
      >
        {leftTab === 'outline' ? (
          <FormBuilderOutline
            elements={document.elements}
            selectedKey={state.selectedKey}
            onSelect={selectKey}
          />
        ) : undefined}
      </DesignerPalette>
    );

  const toolbar = (
    <>
      <Link
        id="service-request-form-builder-back"
        href={host.backHref}
        className="flex min-w-0 items-center gap-1.5 rounded px-1 py-1 text-sm text-[rgb(var(--color-text-700))] hover:text-[rgb(var(--color-text-900))] focus:outline-none focus-visible:ring-2 focus-visible:ring-[rgb(var(--color-primary-400))]"
      >
        <ArrowLeft aria-hidden="true" className="h-4 w-4 shrink-0" />
        <span className="max-w-[16rem] truncate">{documentName}</span>
      </Link>
      <span className="h-5 w-px shrink-0 bg-[rgb(var(--color-border-200))]" />
      <Button
        id="service-request-form-builder-undo"
        variant="ghost"
        size="icon"
        tooltipText={t('formBuilder.toolbar.undo')}
        disabled={!canUndo(state)}
        onClick={() => setState(undo)}
      >
        <Undo2 className="h-4 w-4" />
      </Button>
      <Button
        id="service-request-form-builder-redo"
        variant="ghost"
        size="icon"
        tooltipText={t('formBuilder.toolbar.redo')}
        disabled={!canRedo(state)}
        onClick={() => setState(redo)}
      >
        <Redo2 className="h-4 w-4" />
      </Button>
      <DesignerSaveStatus
        id="service-request-form-builder-save-status"
        i18nNamespace="msp/service-requests"
        state={getDesignerSaveState({
          hasDefinition: true,
          hasWorkflow: lastSavedAt !== null || !isDirty,
          isSaving,
          isDirty,
          lastSavedAt,
        })}
      />
      <span className="flex-1" />
      <div
        role="group"
        aria-label={t('formBuilder.toolbar.mode')}
        className="flex shrink-0 overflow-hidden rounded-md border border-[rgb(var(--color-border-200))]"
      >
        <button
          id="service-request-form-builder-mode-edit"
          type="button"
          aria-pressed={mode === 'edit'}
          onClick={() => setMode('edit')}
          className={modeButtonClass(mode === 'edit')}
        >
          {t('formBuilder.toolbar.edit')}
        </button>
        <button
          id="service-request-form-builder-mode-try"
          type="button"
          aria-pressed={mode === 'try'}
          onClick={enterTryIt}
          className={modeButtonClass(mode === 'try')}
        >
          {t('formBuilder.toolbar.tryIt')}
        </button>
      </div>
      <Button
        id="service-request-form-builder-preview-desktop"
        variant={previewWidth === 'desktop' ? 'soft' : 'ghost'}
        size="icon"
        tooltipText={t('formBuilder.toolbar.desktopWidth')}
        onClick={() => setPreviewWidth('desktop')}
      >
        <Monitor className="h-4 w-4" />
      </Button>
      <Button
        id="service-request-form-builder-preview-mobile"
        variant={previewWidth === 'mobile' ? 'soft' : 'ghost'}
        size="icon"
        tooltipText={t('formBuilder.toolbar.phoneWidth')}
        onClick={() => setPreviewWidth('mobile')}
      >
        <Smartphone className="h-4 w-4" />
      </Button>
      <Button
        id="service-request-form-builder-settings"
        variant={showFormSettings ? 'soft' : 'ghost'}
        size="icon"
        tooltipText={t('formBuilder.toolbar.formSettings')}
        onClick={() => setShowFormSettings((previous) => !previous)}
      >
        <Settings className="h-4 w-4" />
      </Button>
      <DesignerFocusToggle id="service-request-form-builder-focus-toggle" />
      <Button
        id="service-request-form-builder-publish"
        size="sm"
        className="shrink-0 whitespace-nowrap"
        disabled={isPublishing}
        onClick={() => void publish()}
      >
        {isPublishing ? t('editor.publishing') : t('editor.publish')}
      </Button>
    </>
  );

  const canvas =
    mode === 'try' ? (
      <div className="p-6">
        <div className="mx-auto mb-3 flex max-w-2xl items-center justify-between gap-2 rounded-md border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-card))] px-3 py-2">
          <p className="text-xs text-[rgb(var(--color-text-600))]">
            {t('formBuilder.tryIt.banner')}
          </p>
          <div className="flex shrink-0 gap-1.5">
            <Button
              id="service-request-form-builder-try-check"
              variant="outline"
              size="sm"
              onClick={checkTryIt}
            >
              {t('formBuilder.tryIt.check')}
            </Button>
            <Button
              id="service-request-form-builder-try-reset"
              variant="ghost"
              size="sm"
              onClick={() => {
                setTryValues(buildTryItValues(document));
                setTryErrors({});
              }}
            >
              {t('formBuilder.tryIt.reset')}
            </Button>
          </div>
        </div>
        <FormRenderer
          fields={document.elements}
          settings={document.settings}
          values={tryValues}
          onValueChange={(key, value) => {
            setTryValues((previous) => ({ ...previous, [key]: value }));
            setTryErrors((previous) => {
              if (!(key in previous)) return previous;
              const next = { ...previous };
              delete next[key];
              return next;
            });
          }}
          errors={tryErrors}
          visibleFieldKeys={tryVisibleKeys}
          labels={rendererLabels}
          idPrefix="service-request-form-try-field"
          previewWidth={previewWidth}
        />
      </div>
    ) : document.elements.length === 0 && !isGalleryDismissed ? (
      <FormBuilderTemplateGallery
        templates={templates}
        onChoose={(template) => {
          const chosen = template.build();
          setIsGalleryDismissed(true);
          // A template that brings no elements leaves the draft exactly as it is: putting an
          // empty document through the history would only cost the author an undo step.
          if (chosen.elements.length > 0) {
            setState((previous) => replaceDocument(previous, chosen));
          }
        }}
      />
    ) : (
      <FormBuilderCanvas
        elements={document.elements}
        settings={document.settings}
        selectedKey={state.selectedKey}
        onSelect={selectKey}
        onRenameLabel={(key, nextLabel) =>
          setState((previous) => updateElement(previous, key, { label: nextLabel }))
        }
        insertIndex={insertIndex}
        onInsertIndexChange={(index) => {
          setInsertIndex(index);
          if (index !== null) switchTab('add');
        }}
        previewWidth={previewWidth}
        renamingKey={renamingKey}
        onRenamingKeyChange={setRenamingKey}
        labels={rendererLabels}
        onShowTemplates={() => setIsGalleryDismissed(false)}
      />
    );

  const inspector =
    mode === 'try' ? null : (
      <FormBuilderInspector
        element={selected}
        precedingElements={precedingElements}
        settings={document.settings}
        showFormSettings={showFormSettings}
        onChange={(patch, options) =>
          selected && setState((previous) => updateElement(previous, selected.key, patch, options))
        }
        onRenameKey={(nextKeyInput) => {
          if (!selected) return false;
          const previousKey = selected.key;
          // A key that is blank or already on another element cannot be taken; saying so beats
          // leaving the author with a box that quietly keeps showing the old key.
          const issue = elementKeyRenameIssue(document, previousKey, nextKeyInput);
          if (issue) {
            setNotice({
              tone: 'error',
              message: t(
                issue === 'empty'
                  ? 'formBuilder.inspector.renameKeyEmpty'
                  : 'formBuilder.inspector.renameKeyTaken',
                { key: slugifyElementKey(nextKeyInput) }
              ),
            });
            return false;
          }
          setState((previous) => renameElementKey(previous, previousKey, nextKeyInput));
          // Conditions inside the schema are rewritten with the rename. The ticket subject and
          // description templates live on the definition page, out of the builder's reach, so
          // the author is told rather than left to find out at publish.
          if (
            slugifyElementKey(nextKeyInput) !== previousKey &&
            tokenKeys.has(previousKey)
          ) {
            toast(t('formBuilder.inspector.renameBreaksTemplates', { key: previousKey }));
          }
          return true;
        }}
        hasRuleOutsideBuilder={
          !!selected && unadoptedRuleKeys.has(selected.key)
        }
        constraints={hostConstraintsFor(host, selected, document.elements)}
        appearanceControls={host.appearanceControls}
        onDuplicate={() =>
          selected && setState((previous) => duplicateElement(previous, selected.key))
        }
        onDelete={() => selected && setState((previous) => deleteElement(previous, selected.key))}
        onSettingsChange={(patch, options) =>
          setState((previous) => updateSettings(previous, patch, options))
        }
      />
    );

  return (
    <FormBuilderNamespaceContext.Provider value={host.i18nNamespace}>
    <DndContext
      sensors={sensors}
      collisionDetection={closestCenter}
      onDragStart={handleDragStart}
      onDragEnd={handleDragEnd}
    >
      <DesignerShell
        rootRef={builderRef}
        idPrefix="service-request-form-builder"
        toolbar={toolbar}
        leftPane={leftPane}
        inspector={inspector}
        inspectorWidth={inspectorWidth}
        inspectorResizeLabel={t('formBuilder.inspector.resize')}
        onInspectorWidthChange={(width) => {
          setInspectorWidth(width);
          storeDesignerSidebarWidth(storageNamespace, width);
        }}
        banner={
          notice ? (
            <Alert
              id="service-request-form-builder-notice"
              variant={notice.tone === 'success' ? 'success' : 'destructive'}
              className="shrink-0 rounded-none border-x-0 border-t-0 py-2 pr-2 shadow-none"
            >
              <AlertDescription className="flex items-center gap-2 pl-7">
                <span className="min-w-0 flex-1">
                  {notice.message}
                  {notice.detail ? (
                    <span
                      id="service-request-form-builder-notice-detail"
                      className="block text-xs opacity-80"
                    >
                      {notice.detail}
                    </span>
                  ) : null}
                </span>
                <Button
                  id="service-request-form-builder-notice-dismiss"
                  variant="ghost"
                  size="icon"
                  aria-label={t('common:actions.close', { defaultValue: 'Close' })}
                  onClick={() => setNotice(null)}
                >
                  <X className="h-4 w-4" />
                </Button>
              </AlertDescription>
            </Alert>
          ) : null
        }
      >
        {backup ? (
          <div
            id="service-request-form-builder-restore"
            className="mx-6 mt-4 flex items-center justify-between gap-2 rounded-md border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-card))] px-3 py-2"
          >
            <p className="text-xs text-[rgb(var(--color-text-700))]">
              {t('formBuilder.messages.restoreBackup')}
            </p>
            <div className="flex shrink-0 gap-1.5">
              <Button
                id="service-request-form-builder-restore-apply"
                variant="outline"
                size="sm"
                onClick={() => {
                  setState((previous) => replaceDocument(previous, backup.definition));
                  setBackup(null);
                }}
              >
                {t('formBuilder.messages.restoreBackupApply')}
              </Button>
              <Button
                id="service-request-form-builder-restore-dismiss"
                variant="ghost"
                size="sm"
                onClick={() => {
                  clearDesignerDraftBackup(storageNamespace, documentId);
                  setBackup(null);
                }}
              >
                {t('formBuilder.messages.restoreBackupDismiss')}
              </Button>
            </div>
          </div>
        ) : null}
        {canvas}
      </DesignerShell>
    </DndContext>
    </FormBuilderNamespaceContext.Provider>
  );
}

/** A palette tile that is both clickable and draggable onto an insert line. */
function PaletteTile({
  id,
  label,
  description,
  icon,
  onClick,
}: {
  id: FieldTypeKey;
  label: string;
  description: string;
  icon: string;
  onClick: () => void;
}) {
  const { attributes, listeners, setNodeRef, isDragging } = useDraggable({
    id: `palette:${id}`,
    data: { kind: 'palette' },
  });
  const Icon = PALETTE_ICON_MAP[icon] ?? Square;

  return (
    <DesignerPaletteTile
      item={{ id, label, description }}
      elementId={`service-request-form-builder-add-${id}`}
      icon={<Icon className="h-4 w-4" />}
      isDragging={isDragging}
      onClick={onClick}
      drag={{
        innerRef: setNodeRef,
        containerProps: attributes as unknown as Record<string, unknown>,
        handleProps: listeners as unknown as Record<string, unknown>,
      }}
    />
  );
}
