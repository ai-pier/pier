import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import type { PermissionMode } from '@ai-pier/core';
import { Icon, type IconName } from './Icon.tsx';

export type ConfirmTone = 'default' | 'warning' | 'danger';

export interface ConfirmDialogOptions {
  title: string;
  description: string;
  confirmLabel: string;
  cancelLabel: string;
  tone?: ConfirmTone;
  icon?: IconName;
  testId?: string;
}

export type ConfirmFn = (options: ConfirmDialogOptions) => Promise<boolean>;

interface PendingConfirm {
  options: ConfirmDialogOptions;
  resolve(accepted: boolean): void;
}

const CONFIRM_DIALOG_LAYER_ATTR = 'data-confirm-dialog-layer';

/**
 * Returns true when an event originated inside an open ConfirmDialog overlay,
 * allowing popovers underneath (e.g. ExecutionPanel) to ignore clicks on the
 * confirmation modal instead of prematurely dismissing themselves.
 */
export function isEventInsideConfirmDialog(event: Event): boolean {
  if (typeof event.composedPath === 'function') {
    for (const node of event.composedPath()) {
      if (node instanceof Element && node.hasAttribute(CONFIRM_DIALOG_LAYER_ATTR)) {
        return true;
      }
    }
  }
  return (
    event.target instanceof Element &&
    Boolean(event.target.closest(`[${CONFIRM_DIALOG_LAYER_ATTR}]`))
  );
}

export function elevatedPermissionConfirmOptions(
  mode: Pick<PermissionMode, 'label'> | undefined,
  isEn: boolean,
): ConfirmDialogOptions {
  const label = mode?.label?.trim();
  const title = isEn
    ? label
      ? `Enable ${label}?`
      : 'Enable Full Access?'
    : label
      ? label.endsWith('权限')
        ? `启用${label}？`
        : `启用${label}权限？`
      : '启用完全访问权限？';
  return {
    title,
    description: isEn
      ? 'The agent will be able to run commands and modify files without per-step approval. Only enable this in trusted workspaces.'
      : 'Agent 将可直接执行命令与修改文件，无需逐项手动批准。仅建议在受信任的工作目录中开启。',
    confirmLabel: isEn ? 'Enable' : '确认启用',
    cancelLabel: isEn ? 'Cancel' : '取消',
    tone: 'warning',
    icon: 'shield',
    testId: 'permission-confirm-dialog',
  };
}

const ConfirmContext = createContext<ConfirmFn | null>(null);

export function useConfirm(): ConfirmFn {
  const confirm = useContext(ConfirmContext);
  if (!confirm) {
    throw new Error('useConfirm must be used within ConfirmDialogProvider');
  }
  return confirm;
}

export function ConfirmDialog({
  options,
  onConfirm,
  onCancel,
}: {
  options: ConfirmDialogOptions;
  onConfirm(): void;
  onCancel(): void;
}) {
  const titleId = useId();
  const descriptionId = useId();
  const cancelRef = useRef<HTMLButtonElement>(null);
  const confirmRef = useRef<HTMLButtonElement>(null);
  const tone = options.tone ?? 'default';
  const testId = options.testId ?? 'confirm-dialog';

  useEffect(() => {
    const previousFocus =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    cancelRef.current?.focus({ preventScroll: true });

    function onKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopImmediatePropagation();
        onCancel();
        return;
      }
      if (event.key === 'Tab') {
        const focusables = [cancelRef.current, confirmRef.current].filter(
          (node): node is HTMLButtonElement => Boolean(node && !node.disabled),
        );
        if (focusables.length < 2) return;
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        if (event.shiftKey && document.activeElement === first) {
          event.preventDefault();
          last.focus();
        } else if (!event.shiftKey && document.activeElement === last) {
          event.preventDefault();
          first.focus();
        }
      }
    }

    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
      if (previousFocus && previousFocus.isConnected) {
        previousFocus.focus({ preventScroll: true });
      }
    };
  }, [onCancel]);

  if (typeof document === 'undefined') return null;

  return createPortal(
    <div
      className="confirm-dialog-overlay"
      role="presentation"
      data-confirm-dialog-layer="true"
      onClick={(event) => {
        if (event.target === event.currentTarget) onCancel();
      }}
    >
      <section
        role="alertdialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={descriptionId}
        className={`confirm-dialog-card is-${tone}`}
        data-testid={testId}
      >
        <div className="confirm-dialog-handle" aria-hidden="true" />
        <div className="confirm-dialog-body">
          {options.icon && (
            <span className={`confirm-dialog-icon is-${tone}`} aria-hidden="true">
              <Icon name={options.icon} size={18} />
            </span>
          )}
          <div className="confirm-dialog-copy">
            <h2 id={titleId} className="confirm-dialog-title">
              {options.title}
            </h2>
            <p id={descriptionId} className="confirm-dialog-desc">
              {options.description}
            </p>
          </div>
        </div>
        <div className="confirm-dialog-actions">
          <button
            ref={cancelRef}
            type="button"
            className="confirm-dialog-btn is-cancel"
            data-testid={`${testId}-cancel`}
            onClick={onCancel}
          >
            {options.cancelLabel}
          </button>
          <button
            ref={confirmRef}
            type="button"
            className={`confirm-dialog-btn is-confirm is-${tone}`}
            data-testid={`${testId}-confirm`}
            onClick={onConfirm}
          >
            {options.confirmLabel}
          </button>
        </div>
      </section>
    </div>,
    document.body,
  );
}

export function ConfirmDialogProvider({ children }: { children: ReactNode }) {
  const activeRef = useRef<PendingConfirm | null>(null);
  const queueRef = useRef<PendingConfirm[]>([]);
  const [active, setActive] = useState<PendingConfirm | null>(null);

  const confirm = useCallback<ConfirmFn>((options) => {
    return new Promise<boolean>((resolve) => {
      const entry: PendingConfirm = { options, resolve };
      if (!activeRef.current) {
        activeRef.current = entry;
        setActive(entry);
      } else {
        queueRef.current.push(entry);
      }
    });
  }, []);

  const settle = useCallback((accepted: boolean) => {
    const current = activeRef.current;
    if (!current) return;
    const next = queueRef.current.shift() ?? null;
    activeRef.current = next;
    setActive(next);
    current.resolve(accepted);
  }, []);

  useEffect(() => {
    return () => {
      const current = activeRef.current;
      activeRef.current = null;
      const pending = queueRef.current.splice(0);
      current?.resolve(false);
      for (const item of pending) item.resolve(false);
    };
  }, []);

  const handleConfirm = useCallback(() => settle(true), [settle]);
  const handleCancel = useCallback(() => settle(false), [settle]);

  return (
    <ConfirmContext.Provider value={confirm}>
      {children}
      {active && (
        <ConfirmDialog options={active.options} onConfirm={handleConfirm} onCancel={handleCancel} />
      )}
    </ConfirmContext.Provider>
  );
}
