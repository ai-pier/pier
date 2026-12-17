import { formatPermissionLabel } from '../composer/headless.ts';
import type { PierForkMode, ResolvedForkState } from './fork-logic.ts';
import type { PierLocale } from './shared.ts';

export interface ForkModeControlsProps {
  forkState: ResolvedForkState;
  allowReadOnlyFork: boolean;
  readOnlyOnly: boolean;
  disabled: boolean;
  locale: PierLocale;
  onSelectMode: (mode: PierForkMode) => void;
}

export function ForkModeControls({
  forkState,
  allowReadOnlyFork,
  readOnlyOnly,
  disabled,
  locale,
  onSelectMode,
}: ForkModeControlsProps) {
  const isEn = locale === 'en';
  const isReadOnly = forkState.effectiveForkMode === 'read-only';
  const showModeSelector = allowReadOnlyFork || forkState.isReadOnlyLocked;
  const readOnlyLabel = formatPermissionLabel(
    forkState.resolvedReadOnlyOption,
    forkState.resolvedReadOnlyMode,
    locale,
  );

  return (
    <>
      {showModeSelector && (
        <div
          className="pier-segment"
          role="radiogroup"
          aria-label={isEn ? 'Fork mode' : '分叉模式'}
          data-testid="pier-fork-mode-selector"
        >
          <button
            type="button"
            role="radio"
            aria-checked={!isReadOnly}
            data-testid="pier-fork-mode-normal"
            disabled={disabled || forkState.isReadOnlyLocked}
            className={'pier-segment-btn' + (!isReadOnly ? ' is-active' : '')}
            onClick={() => onSelectMode('normal')}
          >
            <strong>{isEn ? 'Normal Fork' : '普通 Fork'}</strong>
            <small>
              {forkState.isReadOnlyLocked
                ? isEn
                  ? 'Unavailable (read-only ceiling locked)'
                  : '已禁用（仅允许只读分叉）'
                : isEn
                  ? 'Continue editing and running with inherited permissions'
                  : '继承原会话权限，可继续编辑与执行'}
            </small>
          </button>
          <button
            type="button"
            role="radio"
            aria-checked={isReadOnly}
            data-testid="pier-fork-mode-readonly"
            disabled={disabled}
            className={'pier-segment-btn' + (isReadOnly ? ' is-active' : '')}
            onClick={() => onSelectMode('read-only')}
          >
            <strong>{isEn ? 'Read-only Fork' : '只读 Fork'}</strong>
            <small>
              {isEn
                ? 'Locks immutable read-only ceiling for safe exploration'
                : '锁定只读权限上限，仅分析与讨论'}
            </small>
          </button>
        </div>
      )}

      {isReadOnly && (
        <div
          className="pier-fork-readonly-banner"
          role="note"
          data-testid="pier-fork-readonly-notice"
        >
          <div className="pier-fork-readonly-head">
            <span className="pier-tag is-warning">{isEn ? 'Locked' : '权限已锁定'}</span>
            <span>
              {isEn
                ? `Read-only permission locked (${readOnlyLabel})`
                : `已锁定只读权限模式（${readOnlyLabel}）`}
            </span>
          </div>
          <p>
            {forkState.sourceLockedReadOnly
              ? isEn
                ? 'The source session is locked to a read-only ceiling. This fork inherits the immutable server-enforced ceiling — file writes, command mutations, and write approvals remain blocked.'
                : '源会话已启用不可突破的只读权限上限，本次分叉将自动继承只读锁，禁止写入文件、修改环境或审批放行写操作。'
              : readOnlyOnly
                ? isEn
                  ? 'Your current access only permits Read-only Fork. The forked session will be locked to read-only analysis with zero write or approval escalation.'
                  : '当前权限仅支持只读 Fork。分叉后的新会话将被服务端永久锁定为只读上限，仅用于阅读与分析，不可提权写入。'
                : isEn
                  ? 'The server will persist an immutable read-only permission ceiling (maxPermissionMode) on the new session — file writes, destructive commands, and write approvals are permanently blocked.'
                  : '服务端将为分叉会话写入不可突破的只读权限上限锁（maxPermissionMode），后续追问、子分叉及审批均无法越权写入或修改环境。'}
          </p>
        </div>
      )}

      {!isReadOnly && forkState.sourceMaxPermissionMode && (
        <div className="pier-alert is-info" role="note" data-testid="pier-fork-ceiling-notice">
          {isEn
            ? `Source session permission ceiling: ${forkState.sourceMaxPermissionMode}. Modes above this ceiling are hidden.`
            : `源会话已设置权限上限（${forkState.sourceMaxPermissionMode}），超出该上限的模式已自动隐藏。`}
        </div>
      )}
    </>
  );
}
