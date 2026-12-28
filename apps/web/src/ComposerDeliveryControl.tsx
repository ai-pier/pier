import type { ComposerEffectiveDeliveryMode } from './composer-send-state.ts';

export interface ComposerDeliveryControlProps {
  canSteer: boolean;
  canInterruptSend?: boolean;
  canQueue: boolean;
  effectiveDeliveryMode?: ComposerEffectiveDeliveryMode;
  onSelectMode?: (mode: ComposerEffectiveDeliveryMode) => void;
  disabled?: boolean;
  isEn: boolean;
}

/**
 * Interactive composer delivery switcher while a session is busy:
 * - Steer + Queue (`canSteer && canQueue`): clickable segmented toggle (`直接插入` / `排队`).
 * - Interrupt + Queue (`!canSteer && canInterruptSend && canQueue`): clickable segmented toggle (`排队` / `打断插入`).
 * - Queue only (`!canSteer && !canInterruptSend && canQueue`): borderless plain status hint (never looks like a button).
 */
export function ComposerDeliveryControl({
  canSteer,
  canInterruptSend = false,
  canQueue,
  effectiveDeliveryMode,
  onSelectMode,
  disabled = false,
  isEn,
}: ComposerDeliveryControlProps) {
  if (canSteer && canQueue) {
    const activeMode: 'steer' | 'queue' = effectiveDeliveryMode === 'queue' ? 'queue' : 'steer';
    return (
      <div
        className="session-delivery-switch"
        role="group"
        aria-label={isEn ? 'In-flight delivery mode' : '运行中发送方式'}
        data-testid="composer-delivery-pill"
        data-delivery-kind="steer-queue"
        data-delivery-mode={activeMode}
      >
        <button
          type="button"
          className={
            'session-delivery-seg is-direct' + (activeMode === 'steer' ? ' is-active' : '')
          }
          data-testid="composer-delivery-direct"
          aria-pressed={activeMode === 'steer'}
          disabled={disabled}
          title={
            isEn
              ? 'Steer (Insert): inject directly into the active turn without waiting in queue'
              : '引导（直接插入）：不排队，直接插进正在运行的轮次'
          }
          onClick={() => onSelectMode?.('steer')}
        >
          {isEn ? 'Insert' : '直接插入'}
        </button>
        <button
          type="button"
          className={'session-delivery-seg is-queue' + (activeMode === 'queue' ? ' is-active' : '')}
          data-testid="composer-delivery-queue"
          aria-pressed={activeMode === 'queue'}
          disabled={disabled}
          title={
            isEn
              ? 'Add to queue and send in order after the current turn finishes'
              : '加入排队，等当前轮结束后按序发送'
          }
          onClick={() => onSelectMode?.('queue')}
        >
          {isEn ? 'Queue' : '排队'}
        </button>
      </div>
    );
  }

  if (!canSteer && canInterruptSend && canQueue) {
    const activeMode: 'queue' | 'interrupt' =
      effectiveDeliveryMode === 'interrupt' ? 'interrupt' : 'queue';
    return (
      <div
        className="session-delivery-switch"
        role="group"
        aria-label={isEn ? 'In-flight delivery mode' : '运行中发送方式'}
        data-testid="composer-delivery-pill"
        data-delivery-kind="interrupt-queue"
        data-delivery-mode={activeMode}
      >
        <button
          type="button"
          className={'session-delivery-seg is-queue' + (activeMode === 'queue' ? ' is-active' : '')}
          data-testid="composer-delivery-queue"
          aria-pressed={activeMode === 'queue'}
          disabled={disabled}
          title={
            isEn
              ? 'Add to queue and send in order after the current turn finishes'
              : '加入排队，等当前轮结束后按序发送'
          }
          onClick={() => onSelectMode?.('queue')}
        >
          {isEn ? 'Queue' : '排队'}
        </button>
        <button
          type="button"
          className={
            'session-delivery-seg is-interrupt' + (activeMode === 'interrupt' ? ' is-active' : '')
          }
          data-testid="composer-delivery-interrupt"
          aria-pressed={activeMode === 'interrupt'}
          disabled={disabled}
          title={
            isEn
              ? 'Interrupt the current turn and send this message immediately'
              : '打断当前轮次并立即发送本条消息'
          }
          onClick={() => onSelectMode?.('interrupt')}
        >
          {isEn ? 'Interrupt' : '打断插入'}
        </button>
      </div>
    );
  }

  if (!canSteer && !canInterruptSend && canQueue) {
    return (
      <span
        className="session-delivery-hint"
        data-testid="composer-delivery-pill"
        data-delivery-kind="queue-only"
        data-delivery-mode="queue"
        title={
          isEn
            ? 'Direct insert is unavailable while running; messages will be queued automatically'
            : '当前运行中不支持直接插入，发送后将自动排队'
        }
      >
        {isEn ? 'Queue only' : '仅排队'}
      </span>
    );
  }

  return null;
}

/** Compatibility alias for `ComposerDeliveryControl`. */
export const ComposerDeliveryIndicator = ComposerDeliveryControl;
