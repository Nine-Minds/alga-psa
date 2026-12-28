'use client';

/**
 * Expression Editor Component
 *
 * A Monaco-based editor for JSONata workflow expressions with:
 * - Syntax highlighting
 * - Context-aware autocomplete
 * - Single-line and multi-line modes
 * - Form field styling integration
 */

import React, { useRef, useEffect, useCallback, useState, useMemo, forwardRef, useImperativeHandle } from 'react';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import Editor, { loader, useMonaco } from '@monaco-editor/react';
import type * as monaco from 'monaco-editor';
import { registerJsonataLanguage, LANGUAGE_ID } from './jsonataLanguage';
import { useTheme } from 'next-themes';
import { registerJsonataThemes, LIGHT_THEME_NAME, DARK_THEME_NAME } from './jsonataTheme';
import { registerCompletionProvider, type ExpressionContext, type JsonSchema } from './completionProvider';
import { registerHoverProvider } from './hoverProvider';
import { registerSignatureHelpProvider } from './signatureHelpProvider';
import { createDiagnosticsProvider, validateExpression } from './diagnosticsProvider';
import { setExpressionEditorTranslator } from './workflowMetaDescriptions';
import { insertTextIntoMonacoEditor } from '@alga-psa/workflows/expression-authoring';
import { getPathInsertionStart, normalizeInsertedText } from './insertionText';
import { useCaretIntent } from '../caretIntent';

/**
 * Props for the ExpressionEditor component
 */
export interface ExpressionEditorProps {
  /** Current expression value */
  value: string;
  /** Called when the expression changes */
  onChange: (value: string) => void;
  /** Context for autocomplete (schemas for payload, vars, etc.) */
  context?: ExpressionContext;
  /** Height of the editor (default: 32 for single-line, 120 for multi-line) */
  height?: number | string;
  /** Single-line mode (default: true) */
  singleLine?: boolean;
  /** Placeholder text when empty */
  placeholder?: string;
  /** Disable editing */
  disabled?: boolean;
  /** Read-only mode */
  readOnly?: boolean;
  /** Error state for form validation */
  hasError?: boolean;
  /** CSS class name */
  className?: string;
  /** Accessible label */
  ariaLabel?: string;
  /** Optional stable id prefix; the input element gets `${idPrefix}-expr`. */
  idPrefix?: string;
  /** Called when validation errors change */
  onValidationChange?: (errors: string[]) => void;
  /** Called when editor receives focus */
  onFocus?: () => void;
  /** Called when editor loses focus */
  onBlur?: () => void;
}

/**
 * Ref handle for programmatic control
 */
export interface ExpressionEditorHandle {
  /** Focus the editor */
  focus: () => void;
  /** Insert text at cursor position */
  insertAtCursor: (text: string) => void;
  /** Get the editor instance */
  getEditor: () => monaco.editor.IStandaloneCodeEditor | null;
}

// Keep track of whether language/providers are registered globally
// These need to persist across HMR, so we store them on the window object
declare global {
  interface Window {
    __EXPR_EDITOR_STATE__?: {
      languageRegistered: boolean;
      themesRegistered: boolean;
      hoverProviderRegistered: boolean;
      signatureHelpRegistered: boolean;
      completionProviderRegistered: boolean;
      modelContextRegistry: Map<string, ExpressionContext>;
    };
  }
}

// Initialize or retrieve persistent state (survives HMR)
const getEditorState = () => {
  if (typeof window === 'undefined') {
    // SSR - return fresh state that won't be used
    return {
      languageRegistered: false,
      themesRegistered: false,
      hoverProviderRegistered: false,
      signatureHelpRegistered: false,
      completionProviderRegistered: false,
      modelContextRegistry: new Map<string, ExpressionContext>(),
    };
  }
  if (!window.__EXPR_EDITOR_STATE__) {
    window.__EXPR_EDITOR_STATE__ = {
      languageRegistered: false,
      themesRegistered: false,
      hoverProviderRegistered: false,
      signatureHelpRegistered: false,
      completionProviderRegistered: false,
      modelContextRegistry: new Map<string, ExpressionContext>(),
    };
  }
  return window.__EXPR_EDITOR_STATE__;
};

const WORKFLOW_MAPPING_MIME_TYPE = 'application/x-workflow-mapping';

const extractDropText = (dataTransfer: DataTransfer): string | null => {
  const mappingData = dataTransfer.getData(WORKFLOW_MAPPING_MIME_TYPE);
  if (mappingData) {
    try {
      const parsed = JSON.parse(mappingData) as { path?: unknown } | null;
      if (parsed && typeof parsed.path === 'string' && parsed.path.trim()) {
        return parsed.path.trim();
      }
    } catch {
      // ignore and fall back to plain text
    }
  }

  const plain = dataTransfer.getData('text/plain');
  if (plain && plain.trim()) {
    return plain.trim();
  }

  return null;
};

/**
 * When true, render a plain <textarea> instead of the Monaco editor. Monaco's
 * input pipeline (EditContext / suggestion widget) makes it unreliable for
 * programmatic / automated text entry, which silently corrupts stored JSONata.
 * The textarea keeps the exact same value/onChange contract and persists
 * normally. Syntax highlighting / inline autocomplete are traded for
 * reliability; the "Insert field" picker still works via the imperative handle.
 */
const FORCE_PLAINTEXT_EXPRESSION_EDITOR = true;

/**
 * Expression Editor Component
 */
export const ExpressionEditor = forwardRef<ExpressionEditorHandle, ExpressionEditorProps>(
  function ExpressionEditor(
    {
      value,
      onChange,
      context = {},
      height,
      singleLine = true,
      placeholder,
      disabled = false,
      readOnly = false,
      hasError = false,
      className = '',
      ariaLabel,
      idPrefix,
      onValidationChange,
      onFocus,
      onBlur,
    },
    ref
  ) {
    const { t } = useTranslation('msp/workflows');
    const { t: tCommon } = useTranslation('common');
    const { resolvedTheme } = useTheme();
    const isDark = resolvedTheme === 'dark';
    const editorRef = useRef<monaco.editor.IStandaloneCodeEditor | null>(null);
    const plainTextAreaRef = useRef<HTMLTextAreaElement | null>(null);
    const { intent: caretIntent, handlers: caretHandlers } = useCaretIntent(plainTextAreaRef);
    const monacoRef = useRef<typeof monaco | null>(null);
    const contextRef = useRef<ExpressionContext>(context);
    const diagnosticsProviderRef = useRef<ReturnType<typeof createDiagnosticsProvider> | null>(null);
    const diagnosticsTimeoutRef = useRef<NodeJS.Timeout | null>(null);
    const [isFocused, setIsFocused] = useState(false);
    const [isLoading, setIsLoading] = useState(true);
    const placeholderCollectionRef = useRef<monaco.editor.IEditorDecorationsCollection | null>(null);

    useEffect(() => {
      setExpressionEditorTranslator(t);
    }, [t]);

    // Keep context ref updated and sync to global registry
    useEffect(() => {
      contextRef.current = context;
      // Update the global registry if we have a model
      const model = editorRef.current?.getModel();
      if (model) {
        getEditorState().modelContextRegistry.set(model.uri.toString(), context);
      }
    }, [context]);

    // Computed height
    const computedHeight = useMemo(() => {
      if (height !== undefined) return height;
      return singleLine ? 32 : 120;
    }, [height, singleLine]);

    // Expose methods via ref
    useImperativeHandle(ref, () => ({
      focus: () => {
        if (FORCE_PLAINTEXT_EXPRESSION_EDITOR) {
          plainTextAreaRef.current?.focus();
          return;
        }
        editorRef.current?.focus();
      },
      insertAtCursor: (text: string) => {
        if (FORCE_PLAINTEXT_EXPRESSION_EDITOR) {
          const ta = plainTextAreaRef.current;
          const insert = normalizeInsertedText(text);
          const current = value ?? '';
          // At the caret the author placed, otherwise at the end of the expression.
          const { start: selectionStart, end } = caretIntent.insertionRange(ta, current.length);
          // Complete a partly typed path instead of appending a second copy of it.
          const start = selectionStart === end
            ? getPathInsertionStart(current.slice(0, selectionStart), insert)
            : selectionStart;
          const next = current.slice(0, start) + insert + current.slice(end);
          onChange(next);
          requestAnimationFrame(() => {
            if (ta) {
              const caret = start + insert.length;
              ta.focus();
              ta.setSelectionRange(caret, caret);
              caretIntent.onInserted();
            }
          });
          return;
        }
        const editor = editorRef.current;
        if (!editor) return;
        insertTextIntoMonacoEditor(editor, normalizeInsertedText(text), {
          source: 'expression-editor',
          requireFocus: false,
        });
      },
      getEditor: () => editorRef.current,
    }));

    // Run diagnostics validation
    const runDiagnostics = useCallback(() => {
      const editor = editorRef.current;
      const monacoInstance = monacoRef.current;
      if (!editor || !monacoInstance) return;

      const model = editor.getModel();
      if (!model) return;

      // Run validation
      const expression = model.getValue();
      const diagnostics = validateExpression(expression, contextRef.current);

      // Update markers
      if (diagnosticsProviderRef.current) {
        diagnosticsProviderRef.current.updateDiagnostics(model, contextRef.current);
      }

      // Notify parent of validation errors
      if (onValidationChange) {
        const errors = diagnostics
          .filter(d => d.severity >= 4) // Warnings and errors
          .map(d => d.message);
        onValidationChange(errors);
      }
    }, [onValidationChange]);

    // Handle editor mount
    const handleEditorDidMount = useCallback(
      (editor: monaco.editor.IStandaloneCodeEditor, monacoInstance: typeof monaco) => {
        editorRef.current = editor;
        monacoRef.current = monacoInstance;
        setIsLoading(false);

        // Get the persistent editor state (survives HMR)
        const state = getEditorState();

        // Register language and themes if not already done
        if (!state.languageRegistered) {
          registerJsonataLanguage(monacoInstance);
          state.languageRegistered = true;
        }
        if (!state.themesRegistered) {
          registerJsonataThemes(monacoInstance);
          state.themesRegistered = true;
        }

        // Register hover provider (global, one per monaco instance)
        if (!state.hoverProviderRegistered) {
          registerHoverProvider(monacoInstance, () => contextRef.current);
          state.hoverProviderRegistered = true;
        }

        // Register signature help provider (global, one per monaco instance)
        if (!state.signatureHelpRegistered) {
          registerSignatureHelpProvider(monacoInstance);
          state.signatureHelpRegistered = true;
        }

        // Register completion provider globally (once per monaco instance)
        // Uses modelContextRegistry to get the correct context for each editor
        if (!state.completionProviderRegistered) {
          registerCompletionProvider(monacoInstance, (model) => {
            // Look up context from registry using model URI
            // Use getEditorState() to ensure we always get the current registry
            const currentState = getEditorState();
            if (model) {
              return currentState.modelContextRegistry.get(model.uri.toString()) ?? {};
            }
            return {};
          });
          state.completionProviderRegistered = true;
        }

        // Add this model's context to the global registry
        const model = editor.getModel();
        if (model) {
          state.modelContextRegistry.set(model.uri.toString(), contextRef.current);
        }

        // Create diagnostics provider
        diagnosticsProviderRef.current = createDiagnosticsProvider(monacoInstance);

        // Set up content change handler for diagnostics
        editor.onDidChangeModelContent(() => {
          // Debounce diagnostics
          if (diagnosticsTimeoutRef.current) {
            clearTimeout(diagnosticsTimeoutRef.current);
          }
          diagnosticsTimeoutRef.current = setTimeout(() => {
            runDiagnostics();
          }, 300);
        });

        // Run initial diagnostics
        runDiagnostics();

        // Set up focus handlers
        editor.onDidFocusEditorWidget(() => {
          setIsFocused(true);
          onFocus?.();
        });
        editor.onDidBlurEditorWidget(() => {
          setIsFocused(false);
          onBlur?.();
        });

        // Handle single-line mode: prevent Enter from inserting newline
        if (singleLine) {
          editor.addCommand(monacoInstance.KeyCode.Enter, () => {
            // Do nothing - prevent newline insertion
            // Could trigger form submit or blur here if desired
          });
        }

        // Set up keyboard shortcut for autocomplete
        editor.addCommand(
          monacoInstance.KeyMod.CtrlCmd | monacoInstance.KeyCode.Space,
          () => {
            editor.trigger('keyboard', 'editor.action.triggerSuggest', {});
          }
        );

        // Normalize drag/drop insertion (avoid snippet placeholders like "$0" being inserted).
        const domNode = editor.getDomNode();
        if (domNode) {
          const handleDragOver = (e: DragEvent) => {
            if (!e.dataTransfer) return;
            // Ignore file drops
            if (e.dataTransfer.files && e.dataTransfer.files.length > 0) return;
            if (!extractDropText(e.dataTransfer)) return;
            e.preventDefault();
            e.dataTransfer.dropEffect = 'copy';
          };

          const handleDrop = (e: DragEvent) => {
            if (!e.dataTransfer) return;
            // Ignore file drops
            if (e.dataTransfer.files && e.dataTransfer.files.length > 0) return;
            const text = extractDropText(e.dataTransfer);
            if (!text) return;

            e.preventDefault();
            e.stopPropagation();

            // Move cursor to drop location if possible
            const target = editor.getTargetAtClientPoint(e.clientX, e.clientY);
            if (target && 'position' in target && target.position) {
              const pos = target.position;
              editor.setSelection(new monacoInstance.Selection(pos.lineNumber, pos.column, pos.lineNumber, pos.column));
            }

            insertTextIntoMonacoEditor(editor, normalizeInsertedText(text), {
              source: 'expression-editor-drop',
              requireFocus: false,
            });
          };

          domNode.addEventListener('dragover', handleDragOver, true);
          domNode.addEventListener('drop', handleDrop, true);

          editor.onDidDispose(() => {
            domNode.removeEventListener('dragover', handleDragOver, true);
            domNode.removeEventListener('drop', handleDrop, true);
          });
        }
      },
      [singleLine, onFocus, onBlur, runDiagnostics]
    );

    // Clean up on unmount
    useEffect(() => {
      return () => {
        if (diagnosticsTimeoutRef.current) {
          clearTimeout(diagnosticsTimeoutRef.current);
        }
        // Clear diagnostics markers and remove from context registry
        const editor = editorRef.current;
        const monacoInstance = monacoRef.current;
        if (editor && monacoInstance) {
          const model = editor.getModel();
          if (model) {
            // Remove from context registry
            getEditorState().modelContextRegistry.delete(model.uri.toString());
            // Clear diagnostics markers
            if (diagnosticsProviderRef.current) {
              diagnosticsProviderRef.current.clearDiagnostics(model);
            }
          }
        }
      };
    }, []);

    // Manage placeholder via Monaco decorations (renders at exact text position)
    useEffect(() => {
      const editor = editorRef.current;
      const monacoInstance = monacoRef.current;
      if (!editor || !monacoInstance || isLoading) return;
      const showPlaceholder = !!placeholder && !value && !isFocused;
      if (showPlaceholder) {
        if (!placeholderCollectionRef.current) {
          placeholderCollectionRef.current = editor.createDecorationsCollection();
        }
        placeholderCollectionRef.current.set([{
          range: new monacoInstance.Range(1, 1, 1, 1),
          options: {
            after: {
              content: placeholder,
              inlineClassName: 'expression-editor-placeholder',
            },
          },
        }]);
      } else if (placeholderCollectionRef.current) {
        placeholderCollectionRef.current.clear();
      }
    }, [value, isFocused, isLoading, placeholder]);

    // Handle value change with debouncing
    const handleChange = useCallback(
      (newValue: string | undefined) => {
        onChange(newValue ?? '');
      },
      [onChange]
    );

    // Editor options
    const options: monaco.editor.IStandaloneEditorConstructionOptions = useMemo(
      () => ({
        // Use the classic hidden-textarea input pipeline instead of the
        // browser EditContext API so the model updates from programmatic /
        // automated input as well as IME. (experimentalEditContext: <=0.52,
        // editContext: >=0.53 — set both for version-safety.)
        ...({ experimentalEditContext: false, editContext: false } as Record<string, unknown>),
        // Appearance
        minimap: { enabled: false },
        scrollbar: {
          vertical: singleLine ? 'hidden' : 'auto',
          horizontal: singleLine ? 'auto' : 'auto',
          verticalScrollbarSize: 8,
          horizontalScrollbarSize: 8,
        },
        lineNumbers: singleLine ? 'off' : 'on',
        lineDecorationsWidth: singleLine ? 0 : 10,
        lineNumbersMinChars: singleLine ? 0 : 3,
        glyphMargin: false,
        folding: false,
        renderLineHighlight: singleLine ? 'none' : 'line',
        overviewRulerLanes: 0,
        overviewRulerBorder: false,
        hideCursorInOverviewRuler: true,

        // Behavior
        readOnly: readOnly || disabled,
        wordWrap: singleLine ? 'off' : 'on',
        scrollBeyondLastLine: false,
        automaticLayout: true,

        // Font
        fontSize: 13,
        fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
        fontLigatures: false,

        // Features
        // Suggestions are opt-in (Ctrl+Space / the "Insert field" picker) so
        // that typed/automated input is inserted verbatim — auto-accepting a
        // suggestion on a commit char (e.g. ".") or Enter silently rewrites
        // expressions like `payload.body.x`.
        quickSuggestions: false,
        suggestOnTriggerCharacters: false,
        fixedOverflowWidgets: true,
        acceptSuggestionOnEnter: 'off',
        acceptSuggestionOnCommitCharacter: false,
        tabCompletion: 'off',
        wordBasedSuggestions: 'off',
        parameterHints: { enabled: true },
        suggest: {
          showWords: false,
          showSnippets: true,
          showFunctions: true,
          showVariables: true,
          showKeywords: true,
          insertMode: 'replace',
        },

        // Accessibility
        accessibilitySupport: 'auto',
        ariaLabel: ariaLabel || t('expressionEditor.ariaLabel', { defaultValue: 'Expression editor' }),

        // Padding
        padding: {
          top: singleLine ? 4 : 8,
          bottom: singleLine ? 4 : 8,
        },

        // Cursor
        cursorStyle: 'line',
        cursorBlinking: 'smooth',
      }),
      [singleLine, readOnly, disabled, ariaLabel]
    );

    // Wrapper class names
    const wrapperClasses = useMemo(() => {
      const base = 'rounded-md border transition-colors overflow-hidden';
      const focusRing = isFocused ? 'ring-2 ring-primary-500 ring-offset-1' : '';
      const errorBorder = hasError ? 'border-destructive' : 'border-[rgb(var(--color-border-300))]';
      const disabledStyle = disabled ? 'opacity-50 cursor-not-allowed bg-[rgb(var(--color-border-50))]' : 'bg-[rgb(var(--color-card))]';
      return `${base} ${focusRing} ${errorBorder} ${disabledStyle} ${className}`.trim();
    }, [isFocused, hasError, disabled, className]);

    if (FORCE_PLAINTEXT_EXPRESSION_EDITOR) {
      return (
        <div className={`${wrapperClasses} relative`} style={{ height: computedHeight }}>
          <textarea
            ref={plainTextAreaRef}
            id={idPrefix ? `${idPrefix}-expr` : undefined}
            value={value}
            onChange={(e) => handleChange(e.target.value)}
            onFocus={() => { caretHandlers.onFocus(); setIsFocused(true); onFocus?.(); }}
            onBlur={() => { setIsFocused(false); onBlur?.(); }}
            onMouseUp={caretHandlers.onMouseUp}
            onKeyDown={caretHandlers.onKeyDown}
            placeholder={placeholder}
            disabled={disabled || readOnly}
            spellCheck={false}
            autoCapitalize="off"
            autoCorrect="off"
            wrap={singleLine ? 'off' : 'soft'}
            aria-label={ariaLabel || t('expressionEditor.ariaLabel', { defaultValue: 'Expression editor' })}
            className="h-full w-full resize-none bg-transparent px-2 py-1 pr-12 font-mono text-[13px] leading-5 text-[rgb(var(--color-text-900))] outline-none placeholder:text-gray-400"
            style={{ whiteSpace: singleLine ? 'pre' : 'pre-wrap' }}
          />
          {!disabled && !readOnly && value ? (
            <button
              type="button"
              id={idPrefix ? `${idPrefix}-expr-clear` : undefined}
              aria-label={t('expressionEditor.clearAriaLabel', { defaultValue: 'Clear expression' })}
              onClick={() => { handleChange(''); plainTextAreaRef.current?.focus(); }}
              className="absolute right-1 top-1 rounded px-1.5 py-0.5 text-[10px] font-medium text-gray-500 hover:bg-[rgb(var(--color-border-100))] hover:text-gray-800"
            >
              {t('expressionEditor.clear', { defaultValue: 'Clear' })}
            </button>
          ) : null}
        </div>
      );
    }

    return (
      <div className={wrapperClasses} style={{ height: computedHeight }}>
        {isLoading && (
          <div className="flex items-center justify-center h-full text-gray-400 text-sm">
            {tCommon('skeletons.editor.loading', { defaultValue: 'Loading editor...' })}
          </div>
        )}
        <Editor
          height="100%"
          language={LANGUAGE_ID}
          theme={isDark ? DARK_THEME_NAME : LIGHT_THEME_NAME}
          value={value}
          onChange={handleChange}
          onMount={handleEditorDidMount}
          options={options}
          loading={null} // We handle loading ourselves
        />
      </div>
    );
  }
);

export type { ExpressionContext, JsonSchema };
export default ExpressionEditor;
