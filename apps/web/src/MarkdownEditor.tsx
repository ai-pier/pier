import { useImperativeHandle, useLayoutEffect, useRef, useState, type Ref } from 'react';
import { history } from '@codemirror/commands';
import { Compartment, EditorState, Prec, Transaction } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { createMarkdownLiveExtensions, mentionTitlesFacet } from './markdown-live-preview.ts';

export interface EditorHandle {
  focus(): void;
  getCaret(): number;
  setCaret(pos: number): void;
  /** Apply caret atomically with the next controlled `value` sync (e.g. after inserting @mention). */
  queueCaret(pos: number): void;
  getValue(): string;
  scrollToBottom(): void;
  getElement(): HTMLElement | null;
}

export interface MarkdownEditorProps {
  ref?: Ref<EditorHandle>;
  markdown: boolean;
  variant: 'composer' | 'modal';
  resetKey?: string;
  id?: string;
  rows?: number;
  ariaLabel?: string;
  testId?: string;
  placeholder?: string;
  value: string;
  readOnly?: boolean;
  disabled?: boolean;
  acceptsFiles?: boolean;
  submitOnEnter: boolean;
  mentionTitles?: readonly string[];
  onChange(nextText: string, caret: number): void;
  onSelectionChange?(text: string, caret: number): void;
  onSubmit(): void;
  onMentionKeyDown?(event: KeyboardEvent): boolean;
}

function buildContentAttributes({
  id,
  ariaLabel,
  testId,
  placeholder,
  disabled,
  readOnly,
}: {
  id?: string;
  ariaLabel?: string;
  testId?: string;
  placeholder?: string;
  disabled?: boolean;
  readOnly?: boolean;
}): Record<string, string> {
  const attrs: Record<string, string> = {
    role: 'textbox',
    'aria-multiline': 'true',
    placeholder: placeholder ?? '',
    'aria-placeholder': placeholder ?? '',
  };
  if (id) attrs.id = id;
  if (ariaLabel) attrs['aria-label'] = ariaLabel;
  if (testId) attrs['data-testid'] = testId;
  if (disabled) attrs['aria-disabled'] = 'true';
  if (readOnly) attrs['aria-readonly'] = 'true';
  return attrs;
}

const draftHistory = new Compartment();

function clearDraft(view: EditorView) {
  // setState replaces the document without notifying Android's EditContext.
  // Send a real deletion and reset undo/redo in the same view update.
  const clear = view.state.update({
    changes: { from: 0, to: view.state.doc.length },
    selection: { anchor: 0 },
    effects: draftHistory.reconfigure([]),
  });
  view.update([clear, clear.state.update({ effects: draftHistory.reconfigure(history()) })]);
}

const emptyMentions: readonly string[] = [];
const EDITOR_RAW_VALUE_SYMBOL = Symbol.for('pier.editor.getRawValue');
type ContentDOMWithRawGetter = HTMLElement & {
  [EDITOR_RAW_VALUE_SYMBOL]?: () => string;
};

export function MarkdownEditor({
  ref,
  markdown,
  variant,
  resetKey,
  id,
  rows,
  ariaLabel,
  testId,
  placeholder,
  value,
  readOnly = false,
  disabled = false,
  acceptsFiles = false,
  submitOnEnter,
  mentionTitles = emptyMentions,
  onChange,
  onSelectionChange,
  onSubmit,
  onMentionKeyDown,
}: MarkdownEditorProps) {
  const hostRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const valueRef = useRef(value);
  valueRef.current = value;

  const [composing, setComposing] = useState(false);

  const editableComp = useRef(new Compartment());
  const attrsComp = useRef(new Compartment());
  const mentionsComp = useRef(new Compartment());
  const syncingRef = useRef(false);
  const composingKeyRef = useRef(false);
  const pendingCaretRef = useRef<number | null>(null);
  const wasReadOnlyRef = useRef(readOnly);

  const callbacksRef = useRef({
    onChange,
    onSelectionChange,
    onSubmit,
    onMentionKeyDown,
    submitOnEnter,
    acceptsFiles,
  });
  callbacksRef.current = {
    onChange,
    onSelectionChange,
    onSubmit,
    onMentionKeyDown,
    submitOnEnter,
    acceptsFiles,
  };

  useImperativeHandle(
    ref,
    () => ({
      focus() {
        if (viewRef.current) viewRef.current.focus();
        else textareaRef.current?.focus();
      },
      getCaret() {
        if (viewRef.current) return viewRef.current.state.selection.main.head;
        if (textareaRef.current) {
          return textareaRef.current.selectionStart ?? valueRef.current.length;
        }
        return valueRef.current.length;
      },
      setCaret(pos: number) {
        if (viewRef.current) {
          const clamped = Math.max(0, Math.min(pos, viewRef.current.state.doc.length));
          viewRef.current.dispatch({ selection: { anchor: clamped } });
        } else if (textareaRef.current) {
          const clamped = Math.max(0, Math.min(pos, textareaRef.current.value.length));
          textareaRef.current.setSelectionRange(clamped, clamped);
        }
      },
      queueCaret(pos: number) {
        pendingCaretRef.current = pos;
      },
      getValue() {
        if (viewRef.current) return viewRef.current.state.doc.toString();
        if (textareaRef.current) return textareaRef.current.value;
        return valueRef.current;
      },
      scrollToBottom() {
        if (viewRef.current) {
          const view = viewRef.current;
          view.scrollDOM.scrollTop = view.scrollDOM.scrollHeight;
          requestAnimationFrame(() => {
            if (viewRef.current === view) {
              view.scrollDOM.scrollTop = view.scrollDOM.scrollHeight;
            }
          });
        } else if (textareaRef.current) {
          textareaRef.current.scrollTop = textareaRef.current.scrollHeight;
        }
      },
      getElement() {
        if (viewRef.current) return viewRef.current.contentDOM;
        return textareaRef.current;
      },
    }),
    [],
  );

  const buildState = (doc: string) => {
    const locked = disabled || readOnly;
    return EditorState.create({
      doc,
      extensions: [
        Prec.highest(
          EditorView.domEventObservers({
            keydown(event, view) {
              composingKeyRef.current =
                event.isComposing || event.keyCode === 229 || view.compositionStarted;
            },
          }),
        ),
        Prec.highest(
          EditorView.domEventHandlers({
            keydown(event) {
              if (composingKeyRef.current) return false;
              return callbacksRef.current.onMentionKeyDown?.(event) ?? false;
            },
            paste(event) {
              if (callbacksRef.current.acceptsFiles && event.clipboardData?.files?.length) {
                return true;
              }
              return false;
            },
            drop(event) {
              if (callbacksRef.current.acceptsFiles && event.dataTransfer?.files?.length) {
                return true;
              }
              return false;
            },
            compositionstart() {
              setComposing(true);
              return false;
            },
            compositionend() {
              setComposing(false);
              return false;
            },
          }),
        ),
        draftHistory.of(history()),
        ...createMarkdownLiveExtensions(() => ({
          onSubmit: () => callbacksRef.current.onSubmit(),
          shouldSubmitOnEnter: () =>
            callbacksRef.current.submitOnEnter && matchMedia('(pointer:fine)').matches,
          isComposingKey: () => composingKeyRef.current,
        })),
        editableComp.current.of([EditorState.readOnly.of(locked), EditorView.editable.of(!locked)]),
        EditorView.contentAttributes.of((view) =>
          view.state.doc.length === 0 ? { 'data-empty': 'true' } : null,
        ),
        attrsComp.current.of(
          EditorView.contentAttributes.of(
            buildContentAttributes({
              id,
              ariaLabel,
              testId,
              placeholder,
              disabled,
              readOnly,
            }),
          ),
        ),
        mentionsComp.current.of(mentionTitlesFacet.of(mentionTitles)),
        EditorView.updateListener.of((update) => {
          if (syncingRef.current) return;
          if (update.docChanged) {
            const nextText = update.state.doc.toString();
            const caret = update.state.selection.main.head;
            try {
              callbacksRef.current.onChange(nextText, caret);
            } catch {
              const accepted = valueRef.current;
              syncingRef.current = true;
              try {
                update.view.dispatch({
                  changes: { from: 0, to: nextText.length, insert: accepted },
                  selection: { anchor: Math.min(caret, accepted.length) },
                  annotations: Transaction.addToHistory.of(false),
                });
              } finally {
                syncingRef.current = false;
              }
            }
          } else if (update.selectionSet) {
            const text = update.state.doc.toString();
            const caret = update.state.selection.main.head;
            callbacksRef.current.onSelectionChange?.(text, caret);
          }
        }),
      ],
    });
  };

  useLayoutEffect(() => {
    if (!markdown || !hostRef.current) {
      viewRef.current?.destroy();
      viewRef.current = null;
      return;
    }
    const view = new EditorView({
      state: buildState(valueRef.current),
      parent: hostRef.current,
    });
    const contentDom = view.contentDOM as ContentDOMWithRawGetter;
    contentDom[EDITOR_RAW_VALUE_SYMBOL] = () => view.state.doc.toString();
    viewRef.current = view;
    // A smaller editor can clip the caret in a long draft without a document
    // or selection change. Let CodeMirror reveal it within its own scroller.
    let height = 0;
    const observer = new ResizeObserver(([entry]) => {
      const previous = height;
      height = entry.contentRect.height;
      if (height < previous && view.hasFocus && view.scrollDOM.scrollHeight > height) {
        view.dispatch({ effects: EditorView.scrollIntoView(view.state.selection.main.head) });
      }
    });
    observer.observe(view.scrollDOM);
    return () => {
      observer.disconnect();
      delete contentDom[EDITOR_RAW_VALUE_SYMBOL];
      view.destroy();
      if (viewRef.current === view) viewRef.current = null;
      pendingCaretRef.current = null;
      setComposing(false);
    };
  }, [markdown, resetKey]);

  useLayoutEffect(() => {
    const view = viewRef.current;
    if (!markdown || !view) {
      wasReadOnlyRef.current = readOnly;
      return;
    }
    const skipHistory = readOnly || wasReadOnlyRef.current;
    wasReadOnlyRef.current = readOnly;
    const current = view.state.doc.toString();
    if (current !== value) {
      const queued = pendingCaretRef.current;
      pendingCaretRef.current = null;
      syncingRef.current = true;
      try {
        if (!value) {
          clearDraft(view);
        } else {
          const prevHead = view.state.selection.main.head;
          const target = queued ?? prevHead;
          const nextHead = Math.max(0, Math.min(target, value.length));
          view.dispatch({
            changes: { from: 0, to: current.length, insert: value },
            selection: { anchor: nextHead },
            ...(skipHistory && { annotations: Transaction.addToHistory.of(false) }),
          });
        }
      } finally {
        syncingRef.current = false;
      }
    } else if (pendingCaretRef.current !== null) {
      const nextHead = Math.max(0, Math.min(pendingCaretRef.current, value.length));
      pendingCaretRef.current = null;
      view.dispatch({ selection: { anchor: nextHead } });
    }
  }, [markdown, value, resetKey, readOnly]);

  useLayoutEffect(() => {
    if (markdown || pendingCaretRef.current === null || !textareaRef.current) return;
    const nextHead = Math.max(
      0,
      Math.min(pendingCaretRef.current, textareaRef.current.value.length),
    );
    pendingCaretRef.current = null;
    textareaRef.current.setSelectionRange(nextHead, nextHead);
  }, [markdown, value, readOnly]);

  useLayoutEffect(() => {
    const view = viewRef.current;
    if (!markdown || !view) return;
    const locked = disabled || readOnly;
    view.dispatch({
      effects: [
        editableComp.current.reconfigure([
          EditorState.readOnly.of(locked),
          EditorView.editable.of(!locked),
        ]),
        attrsComp.current.reconfigure(
          EditorView.contentAttributes.of(
            buildContentAttributes({
              id,
              ariaLabel,
              testId,
              placeholder,
              disabled,
              readOnly,
            }),
          ),
        ),
      ],
    });
  }, [markdown, id, ariaLabel, testId, placeholder, disabled, readOnly]);

  useLayoutEffect(() => {
    const view = viewRef.current;
    if (!markdown || !view) return;
    view.dispatch({
      effects: mentionsComp.current.reconfigure(mentionTitlesFacet.of(mentionTitles)),
    });
  }, [markdown, mentionTitles]);

  if (!markdown) {
    return (
      <textarea
        ref={textareaRef}
        id={id}
        aria-label={ariaLabel}
        rows={rows}
        placeholder={placeholder}
        data-testid={testId}
        value={value}
        readOnly={readOnly}
        disabled={disabled}
        onChange={(event) => {
          const nextText = event.target.value;
          const caret = event.currentTarget.selectionStart ?? nextText.length;
          onChange(nextText, caret);
        }}
        onClick={(event) => {
          const caret = event.currentTarget.selectionStart ?? event.currentTarget.value.length;
          onSelectionChange?.(event.currentTarget.value, caret);
        }}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
          if (onMentionKeyDown?.(event.nativeEvent)) return;
          if (
            event.key === 'Enter' &&
            !event.shiftKey &&
            (event.metaKey ||
              event.ctrlKey ||
              (submitOnEnter && matchMedia('(pointer:fine)').matches))
          ) {
            event.preventDefault();
            onSubmit();
          }
        }}
      />
    );
  }

  return (
    <div
      className={
        `md-editor-shell is-${variant}` +
        (disabled ? ' is-disabled' : '') +
        (readOnly ? ' is-readonly' : '')
      }
      data-markdown-editor="true"
    >
      <div ref={hostRef} className="md-editor-host" />
      {!value && !composing && placeholder && (
        <div className="md-editor-placeholder" aria-hidden="true">
          {placeholder}
        </div>
      )}
    </div>
  );
}
