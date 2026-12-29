import {
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
  type ComponentType,
  type Ref,
} from 'react';
import type { EditorHandoff, MarkdownEditorCodeMirrorProps } from './MarkdownEditorCodeMirror.tsx';
import { loadWithChunkRecovery, prewarmSafe } from './chunk-recovery.ts';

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
  /** Keep the CodeMirror chunk unloaded while the editor lives in a hidden mobile layer. */
  deferLoad?: boolean;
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
  acceptsImages?: boolean;
  submitOnEnter: boolean;
  mentionTitles?: readonly string[];
  onChange(nextText: string, caret: number): void;
  onSelectionChange?(text: string, caret: number): void;
  onSubmit(): void;
  onMentionKeyDown?(event: KeyboardEvent): boolean;
}

type CodeMirrorComponent = ComponentType<MarkdownEditorCodeMirrorProps>;

let loadedCodeMirror: CodeMirrorComponent | null = null;
let loadingCodeMirror: Promise<CodeMirrorComponent> | null = null;

/** Preload the CodeMirror chunk ahead of composer mount without blocking first paint. */
export function preloadMarkdownEditor(): Promise<CodeMirrorComponent> {
  if (loadedCodeMirror) return Promise.resolve(loadedCodeMirror);
  loadingCodeMirror ??= loadWithChunkRecovery(() => import('./MarkdownEditorCodeMirror.tsx'), {
    allowAutoReload: false,
  }).then(
    (mod) => {
      loadedCodeMirror = mod.MarkdownEditorCodeMirror;
      return loadedCodeMirror;
    },
    (error: unknown) => {
      loadingCodeMirror = null;
      throw error;
    },
  );
  return loadingCodeMirror;
}

/** Fire-and-forget prewarm for the CodeMirror chunk that never leaks unhandled rejections. */
export function prewarmMarkdownEditor(): void {
  prewarmSafe(preloadMarkdownEditor);
}

export function MarkdownEditor(props: MarkdownEditorProps) {
  const {
    ref,
    markdown,
    deferLoad = false,
    variant,
    id,
    rows,
    ariaLabel,
    testId,
    placeholder,
    value,
    readOnly = false,
    disabled = false,
    submitOnEnter,
    onChange,
    onSelectionChange,
    onSubmit,
    onMentionKeyDown,
  } = props;

  const cmHandleRef = useRef<EditorHandle | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const valueRef = useRef(value);
  valueRef.current = value;
  const pendingCaretRef = useRef<number | null>(null);
  const wantFocusRef = useRef(false);
  const fallbackComposingRef = useRef(false);
  const pendingEditorRef = useRef<CodeMirrorComponent | null>(null);
  const handoffRef = useRef<EditorHandoff | null>(null);

  const [codeMirror, setCodeMirror] = useState<CodeMirrorComponent | null>(() =>
    markdown && !deferLoad ? loadedCodeMirror : null,
  );
  const [loadFailed, setLoadFailed] = useState(false);

  const captureFallbackHandoff = useCallback((): EditorHandoff => {
    const el = textareaRef.current;
    const activeEl = typeof document !== 'undefined' ? document.activeElement : null;
    const active = el !== null && activeEl === el;
    const focusMovedElsewhere =
      activeEl !== null &&
      activeEl !== document.body &&
      activeEl !== document.documentElement &&
      activeEl !== el;
    const focus = active || (wantFocusRef.current && !focusMovedElsewhere);
    wantFocusRef.current = false;
    const fallbackCaret = valueRef.current.length;
    return {
      focus,
      anchor: el?.selectionStart ?? fallbackCaret,
      head: el?.selectionEnd ?? fallbackCaret,
      scrollTop: el?.scrollTop ?? 0,
    };
  }, []);

  const promoteCodeMirror = useCallback(
    (component: CodeMirrorComponent) => {
      handoffRef.current = captureFallbackHandoff();
      pendingEditorRef.current = null;
      setCodeMirror(() => component);
    },
    [captureFallbackHandoff],
  );

  useEffect(() => {
    if (!markdown || deferLoad || codeMirror) return;
    if (loadedCodeMirror) {
      if (fallbackComposingRef.current) {
        pendingEditorRef.current = loadedCodeMirror;
      } else {
        promoteCodeMirror(loadedCodeMirror);
      }
      return;
    }
    let cancelled = false;
    setLoadFailed(false);
    void preloadMarkdownEditor().then(
      (component) => {
        if (cancelled) return;
        if (fallbackComposingRef.current) {
          pendingEditorRef.current = component;
        } else {
          promoteCodeMirror(component);
        }
      },
      (error: unknown) => {
        if (typeof console !== 'undefined' && typeof console.warn === 'function') {
          console.warn(
            '[ai-pier] Rich markdown editor unavailable; falling back to plain editor:',
            error,
          );
        }
        if (!cancelled) setLoadFailed(true);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [markdown, deferLoad, codeMirror, promoteCodeMirror]);

  const activeCodeMirror = markdown && !loadFailed ? codeMirror : null;

  useImperativeHandle(
    ref,
    () => ({
      focus() {
        if (cmHandleRef.current) {
          cmHandleRef.current.focus();
        } else if (textareaRef.current && !textareaRef.current.disabled) {
          wantFocusRef.current = true;
          textareaRef.current.focus();
        }
      },
      getCaret() {
        if (cmHandleRef.current) return cmHandleRef.current.getCaret();
        if (textareaRef.current) {
          return textareaRef.current.selectionStart ?? valueRef.current.length;
        }
        return valueRef.current.length;
      },
      setCaret(pos: number) {
        if (cmHandleRef.current) {
          cmHandleRef.current.setCaret(pos);
        } else if (textareaRef.current) {
          const clamped = Math.max(0, Math.min(pos, textareaRef.current.value.length));
          textareaRef.current.setSelectionRange(clamped, clamped);
        } else {
          pendingCaretRef.current = pos;
        }
      },
      queueCaret(pos: number) {
        if (cmHandleRef.current) cmHandleRef.current.queueCaret(pos);
        else pendingCaretRef.current = pos;
      },
      getValue() {
        if (cmHandleRef.current) return cmHandleRef.current.getValue();
        if (textareaRef.current) return textareaRef.current.value;
        return valueRef.current;
      },
      scrollToBottom() {
        if (cmHandleRef.current) cmHandleRef.current.scrollToBottom();
        else if (textareaRef.current) {
          textareaRef.current.scrollTop = textareaRef.current.scrollHeight;
        }
      },
      getElement() {
        if (cmHandleRef.current) return cmHandleRef.current.getElement();
        return textareaRef.current;
      },
    }),
    [],
  );

  useLayoutEffect(() => {
    if (activeCodeMirror || pendingCaretRef.current === null || !textareaRef.current) return;
    const nextHead = Math.max(
      0,
      Math.min(pendingCaretRef.current, textareaRef.current.value.length),
    );
    pendingCaretRef.current = null;
    textareaRef.current.setSelectionRange(nextHead, nextHead);
  }, [activeCodeMirror, value, readOnly]);

  const clearHandoff = useCallback(() => {
    handoffRef.current = null;
    pendingCaretRef.current = null;
  }, []);

  if (activeCodeMirror) {
    const CodeMirror = activeCodeMirror;
    const { markdown: _markdown, deferLoad: _deferLoad, ref: _ref, ...rest } = props;
    return (
      <CodeMirror
        {...rest}
        ref={cmHandleRef}
        initialHandoff={handoffRef.current}
        initialQueuedCaret={pendingCaretRef.current}
        onHandoffConsumed={clearHandoff}
      />
    );
  }

  const isPlainMode = !markdown || loadFailed;
  const textarea = (
    <textarea
      ref={textareaRef}
      className={isPlainMode ? undefined : 'md-editor-fallback'}
      id={isPlainMode ? id : undefined}
      aria-label={isPlainMode ? ariaLabel : undefined}
      data-testid={isPlainMode ? testId : undefined}
      rows={rows}
      placeholder={placeholder}
      value={value}
      readOnly={readOnly}
      disabled={disabled}
      onFocus={() => {
        wantFocusRef.current = true;
      }}
      onBlur={() => {
        wantFocusRef.current = false;
      }}
      onCompositionStart={() => {
        fallbackComposingRef.current = true;
      }}
      onCompositionEnd={() => {
        fallbackComposingRef.current = false;
        if (pendingEditorRef.current) {
          promoteCodeMirror(pendingEditorRef.current);
        }
      }}
      onChange={(event) => {
        const nextText = event.target.value;
        const caret = event.currentTarget.selectionStart ?? nextText.length;
        try {
          onChange(nextText, caret);
        } catch {
          /* Controlled value reverts when draft storage rejects the write. */
        }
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

  if (isPlainMode) return textarea;

  return (
    <div
      className={
        `md-editor-shell is-${variant}` +
        (disabled ? ' is-disabled' : '') +
        (readOnly ? ' is-readonly' : '')
      }
      data-editor-fallback="loading"
    >
      {textarea}
    </div>
  );
}
