import { useImperativeHandle, useLayoutEffect, useRef, useState, type Ref } from 'react';
import { history } from '@codemirror/commands';
import { Compartment, EditorState, Prec, Transaction } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { createMarkdownLiveExtensions, mentionTitlesFacet } from './markdown-live-preview.ts';
import { extractPastedFiles } from './draft-attachments.ts';
import type { EditorHandle, MarkdownEditorProps } from './MarkdownEditor.tsx';

export interface EditorHandoff {
  focus: boolean;
  anchor: number;
  head: number;
  scrollTop: number;
}

export interface MarkdownEditorCodeMirrorProps extends Omit<
  MarkdownEditorProps,
  'markdown' | 'deferLoad'
> {
  ref?: Ref<EditorHandle>;
  initialHandoff?: EditorHandoff | null;
  initialQueuedCaret?: number | null;
  onHandoffConsumed?(): void;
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

export function MarkdownEditorCodeMirror({
  ref,
  variant,
  resetKey,
  id,
  ariaLabel,
  testId,
  placeholder,
  value,
  readOnly = false,
  disabled = false,
  acceptsFiles = false,
  acceptsImages,
  submitOnEnter,
  mentionTitles = emptyMentions,
  onChange,
  onSelectionChange,
  onSubmit,
  onMentionKeyDown,
  initialHandoff,
  initialQueuedCaret,
  onHandoffConsumed,
}: MarkdownEditorCodeMirrorProps) {
  const hostRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const valueRef = useRef(value);
  valueRef.current = value;

  const [composing, setComposing] = useState(false);

  const editableComp = useRef(new Compartment());
  const attrsComp = useRef(new Compartment());
  const mentionsComp = useRef(new Compartment());
  const syncingRef = useRef(false);
  const composingKeyRef = useRef(false);
  const pendingCaretRef = useRef<number | null>(initialQueuedCaret ?? null);
  const handoffRef = useRef<EditorHandoff | null>(initialHandoff ?? null);
  const wasReadOnlyRef = useRef(readOnly);
  const appliedMentionsRef = useRef<readonly string[]>(mentionTitles);

  const callbacksRef = useRef({
    onChange,
    onSelectionChange,
    onSubmit,
    onMentionKeyDown,
    submitOnEnter,
    acceptsFiles,
    acceptsImages,
    onHandoffConsumed,
  });
  callbacksRef.current = {
    onChange,
    onSelectionChange,
    onSubmit,
    onMentionKeyDown,
    submitOnEnter,
    acceptsFiles,
    acceptsImages,
    onHandoffConsumed,
  };

  useImperativeHandle(
    ref,
    () => ({
      focus() {
        viewRef.current?.focus();
      },
      getCaret() {
        if (viewRef.current) return viewRef.current.state.selection.main.head;
        return valueRef.current.length;
      },
      setCaret(pos: number) {
        if (!viewRef.current) return;
        const clamped = Math.max(0, Math.min(pos, viewRef.current.state.doc.length));
        viewRef.current.dispatch({ selection: { anchor: clamped } });
      },
      queueCaret(pos: number) {
        pendingCaretRef.current = pos;
      },
      getValue() {
        if (viewRef.current) return viewRef.current.state.doc.toString();
        return valueRef.current;
      },
      scrollToBottom() {
        const view = viewRef.current;
        if (!view) return;
        view.scrollDOM.scrollTop = view.scrollDOM.scrollHeight;
        requestAnimationFrame(() => {
          if (viewRef.current === view) {
            view.scrollDOM.scrollTop = view.scrollDOM.scrollHeight;
          }
        });
      },
      getElement() {
        return viewRef.current?.contentDOM ?? null;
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
              if (
                callbacksRef.current.acceptsFiles &&
                event.clipboardData &&
                extractPastedFiles(
                  event.clipboardData,
                  callbacksRef.current.acceptsImages ?? callbacksRef.current.acceptsFiles,
                ).length > 0
              ) {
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
    if (!hostRef.current) return;
    const view = new EditorView({
      state: buildState(valueRef.current),
      parent: hostRef.current,
    });
    appliedMentionsRef.current = mentionTitles;
    const contentDom = view.contentDOM as ContentDOMWithRawGetter;
    contentDom[EDITOR_RAW_VALUE_SYMBOL] = () => view.state.doc.toString();
    viewRef.current = view;

    const handoff = handoffRef.current;
    if (handoff) {
      handoffRef.current = null;
      callbacksRef.current.onHandoffConsumed?.();
      const docLen = view.state.doc.length;
      const queued = pendingCaretRef.current;
      pendingCaretRef.current = null;
      const anchor = Math.max(0, Math.min(queued ?? handoff.anchor, docLen));
      const head = Math.max(0, Math.min(queued ?? handoff.head, docLen));
      if (anchor !== 0 || head !== 0) {
        syncingRef.current = true;
        try {
          view.dispatch({
            selection: { anchor, head },
            annotations: Transaction.addToHistory.of(false),
          });
        } finally {
          syncingRef.current = false;
        }
      }
      if (handoff.scrollTop > 0) {
        view.scrollDOM.scrollTop = handoff.scrollTop;
      }
      if (handoff.focus && !disabled && !readOnly) {
        view.focus();
      }
    }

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
  }, [resetKey]);

  useLayoutEffect(() => {
    const view = viewRef.current;
    if (!view) {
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
  }, [value, resetKey, readOnly]);

  useLayoutEffect(() => {
    const view = viewRef.current;
    if (!view) return;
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
  }, [id, ariaLabel, testId, placeholder, disabled, readOnly]);

  useLayoutEffect(() => {
    const view = viewRef.current;
    if (!view || appliedMentionsRef.current === mentionTitles) return;
    appliedMentionsRef.current = mentionTitles;
    view.dispatch({
      effects: mentionsComp.current.reconfigure(mentionTitlesFacet.of(mentionTitles)),
    });
  }, [mentionTitles]);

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
