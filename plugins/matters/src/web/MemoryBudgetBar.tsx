import { useEffect, useState } from 'react';
import { PierSelect } from '../../../../packages/react/src/primitives/PierSelect.tsx';
import {
  computeMemoryBudgetRatio,
  type MemoryBudgetScope,
  type MemoryBudgetSummary,
} from '../memory-budget.ts';
import { Icon } from './Icon.tsx';
import { copyPromptToClipboard, type MemoryCompactTarget } from './memory-compact-targets.ts';

export {
  buildGlobalCompactTargets,
  buildMatterCompactTargets,
  type MemoryCompactTarget,
} from './memory-compact-targets.ts';

export interface MemoryBudgetBarProps {
  scope: MemoryBudgetScope;
  budget: MemoryBudgetSummary;
  ownCount?: number;
  inheritedCount?: number;
  isEn: boolean;
  promptText: string;
  targets: readonly MemoryCompactTarget[];
  selectionMode: 'confirm-multi' | 'inline-picker';
  defaultTargetId?: string;
  onPrefillDraft(sessionId: string, promptText: string): Promise<void>;
  onCreateCoordinator?(): void;
}

export function MemoryBudgetBar({
  scope,
  budget,
  ownCount,
  inheritedCount,
  isEn,
  promptText,
  targets,
  selectionMode,
  defaultTargetId,
  onPrefillDraft,
  onCreateCoordinator,
}: MemoryBudgetBarProps) {
  const fallbackTargetId = defaultTargetId || targets[0]?.sessionId || '';
  const [selectedTargetId, setSelectedTargetId] = useState(fallbackTargetId);
  const [multiPickerOpen, setMultiPickerOpen] = useState(false);
  const [emptyNoticeOpen, setEmptyNoticeOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [errorText, setErrorText] = useState('');
  const [copyStatus, setCopyStatus] = useState<'idle' | 'copied' | 'failed'>('idle');

  const effectiveTargetId = targets.some((t) => t.sessionId === selectedTargetId)
    ? selectedTargetId
    : fallbackTargetId;

  useEffect(() => {
    if (targets.length <= 1 && multiPickerOpen) setMultiPickerOpen(false);
    if (targets.length > 0 && emptyNoticeOpen && !errorText) setEmptyNoticeOpen(false);
  }, [targets.length, multiPickerOpen, emptyNoticeOpen, errorText]);

  useEffect(() => {
    setCopyStatus('idle');
  }, [promptText]);

  const pct = Math.min(100, Math.round(computeMemoryBudgetRatio(budget) * 100));
  const countFmt = `${budget.count} / ${budget.softMaxCount}`;
  const charsFmt = `${budget.totalChars.toLocaleString('en-US')} / ${budget.softMaxChars.toLocaleString('en-US')}`;

  const levelBadge =
    budget.level === 'high'
      ? isEn
        ? 'Review suggested'
        : '建议整理'
      : budget.level === 'warn'
        ? isEn
          ? 'Near soft limit'
          : '接近软上限'
        : isEn
          ? 'Healthy'
          : '水位健康';

  const hintText =
    budget.level === 'high'
      ? isEn
        ? 'Above the soft budget — too much memory lengthens initial context and dilutes key rules. Ask a coordinator to consolidate (writes remain unrestricted).'
        : '已超建议软上限，过多记忆会拉长首轮上下文并稀释重点；建议让主控整理压缩重复或过期条目（仍可随时写入，绝不自动删除）。'
      : budget.level === 'warn'
        ? isEn
          ? 'Memory is growing and can lengthen first-turn context. You can ask a coordinator to tighten duplicates anytime (writes are never blocked).'
          : '记忆正在增多，过长会拉长首轮上下文加载；可随时让主控去重精炼（不会自动删除，也不限制继续写入）。'
        : '';

  async function runPrefill(targetId: string) {
    if (!targetId || busy) return;
    setBusy(true);
    setErrorText('');
    setCopyStatus('idle');
    try {
      await onPrefillDraft(targetId, promptText);
      setMultiPickerOpen(false);
    } catch (err) {
      setErrorText(
        err instanceof Error && err.message
          ? err.message
          : isEn
            ? 'Could not prefill the draft. Copy the prompt below and paste it manually.'
            : '预填草稿失败，可先复制整理指令后手动发给主控。',
      );
      setEmptyNoticeOpen(true);
    } finally {
      setBusy(false);
    }
  }

  function handleTriggerClick() {
    setErrorText('');
    setCopyStatus('idle');
    if (targets.length === 0) {
      setEmptyNoticeOpen(true);
      return;
    }
    if (selectionMode === 'confirm-multi' && targets.length > 1) {
      setMultiPickerOpen((open) => !open);
      return;
    }
    void runPrefill(effectiveTargetId);
  }

  async function handleCopy() {
    setCopyStatus((await copyPromptToClipboard(promptText)) ? 'copied' : 'failed');
  }

  const showInlinePicker = selectionMode === 'inline-picker' && targets.length > 1;
  const triggerClass =
    'matter-memory-budget-btn' +
    (budget.level === 'high' ? ' is-primary' : budget.level === 'warn' ? ' is-warn' : ' is-quiet');

  return (
    <section
      className={`matter-memory-budget is-${budget.level}`}
      data-testid="memory-budget-bar"
      data-budget-level={budget.level}
      data-budget-scope={scope}
      aria-label={isEn ? 'Shared memory budget' : '共享记忆软预算水位'}
    >
      <div className="matter-memory-budget-top">
        <div className="matter-memory-budget-meta">
          <div className="matter-memory-budget-stats">
            <span className="matter-memory-budget-stat" data-testid="memory-budget-count">
              {isEn ? `Entries ${countFmt}` : `条数 ${countFmt}`}
            </span>
            <span className="matter-memory-budget-dot" aria-hidden="true">
              ·
            </span>
            <span className="matter-memory-budget-stat" data-testid="memory-budget-chars">
              {isEn ? `Chars ${charsFmt}` : `字符 ${charsFmt}`}
            </span>
            {scope === 'matter' &&
              ownCount !== undefined &&
              inheritedCount !== undefined &&
              inheritedCount > 0 && (
                <span className="matter-memory-budget-breakdown">
                  {isEn
                    ? `(${ownCount} own + ${inheritedCount} inherited)`
                    : `（自有 ${ownCount} + 继承 ${inheritedCount}）`}
                </span>
              )}
          </div>
          <span
            className={`matter-memory-budget-badge is-${budget.level}`}
            data-testid="memory-budget-level"
          >
            {levelBadge}
          </span>
        </div>

        <div className="matter-memory-budget-actions">
          {showInlinePicker && (
            <div className="matter-memory-budget-picker">
              <PierSelect
                variant="compact"
                locale={isEn ? 'en' : 'zh'}
                ariaLabel={isEn ? 'Target session for compaction' : '整理目标主控或会话'}
                title={isEn ? 'Target session' : '选择接收整理草稿的会话'}
                testId="memory-compact-target-select"
                value={effectiveTargetId}
                options={targets.map((t) => ({ value: t.sessionId, label: t.label }))}
                onChange={setSelectedTargetId}
              />
            </div>
          )}
          <button
            type="button"
            className={triggerClass}
            data-testid="memory-compact-trigger"
            disabled={busy}
            onClick={handleTriggerClick}
          >
            <Icon name="sliders" size={13} />
            <span>
              {busy
                ? isEn
                  ? 'Preparing draft…'
                  : '正在预填草稿…'
                : isEn
                  ? 'Ask coordinator to compact'
                  : '让主控整理压缩记忆'}
            </span>
          </button>
        </div>
      </div>

      <div
        className="matter-memory-budget-track"
        role="progressbar"
        aria-label={isEn ? 'Memory soft budget usage' : '共享记忆软预算使用比例'}
        aria-valuenow={pct}
        aria-valuemin={0}
        aria-valuemax={100}
      >
        <span
          className={`matter-memory-budget-fill is-${budget.level}`}
          style={{ width: `${pct}%` }}
        />
      </div>

      {hintText && (
        <p className="matter-memory-budget-hint" data-testid="memory-budget-hint" role="status">
          {hintText}
        </p>
      )}

      {multiPickerOpen && selectionMode === 'confirm-multi' && targets.length > 1 && (
        <div
          className="matter-memory-budget-panel"
          data-testid="memory-compact-chooser"
          role="region"
          aria-label={isEn ? 'Choose coordinator' : '选择主控会话'}
        >
          <p className="matter-memory-budget-panel-text">
            {isEn
              ? `This matter has ${targets.length} active coordinators. Choose which coordinator should receive the compaction draft (nothing is sent automatically):`
              : `当前事项有 ${targets.length} 个主控会话，请选择由哪个主控接收整理草稿（仅预填输入框，不会自动发送）：`}
          </p>
          <div className="matter-memory-budget-panel-controls">
            <div className="matter-memory-budget-picker">
              <PierSelect
                variant="compact"
                locale={isEn ? 'en' : 'zh'}
                ariaLabel={isEn ? 'Coordinator session' : '选择主控会话'}
                title={isEn ? 'Coordinator session' : '选择主控会话'}
                testId="memory-compact-target-select"
                value={effectiveTargetId}
                options={targets.map((t) => ({ value: t.sessionId, label: t.label }))}
                onChange={setSelectedTargetId}
              />
            </div>
            <button
              type="button"
              className="matter-memory-budget-btn is-primary"
              data-testid="memory-compact-confirm"
              disabled={busy || !effectiveTargetId}
              onClick={() => void runPrefill(effectiveTargetId)}
            >
              {isEn ? 'Prefill coordinator draft' : '预填到该主控草稿'}
            </button>
            <button
              type="button"
              className="matter-memory-budget-btn is-quiet"
              data-testid="memory-compact-cancel"
              onClick={() => setMultiPickerOpen(false)}
            >
              {isEn ? 'Cancel' : '取消'}
            </button>
          </div>
        </div>
      )}

      {emptyNoticeOpen && (
        <div
          className="matter-memory-budget-panel"
          data-testid="memory-compact-empty-notice"
          role="status"
        >
          <p className="matter-memory-budget-panel-text">
            {errorText ||
              (scope === 'matter'
                ? isEn
                  ? 'No active coordinator is assigned to this matter yet. Assign one in Members, create a new coordinator session, or copy the compaction prompt to paste manually.'
                  : '当前事项尚无可用主控会话。可先在「成员会话」将某会话设为主控或新建主控会话，也可以直接复制整理指令手动发给任意会话。'
                : isEn
                  ? 'No online session is currently available to prefill. Copy the compaction prompt below and paste it once a session is open.'
                  : '当前工作区暂无可用在线会话可预填草稿，可先一键复制整理指令，稍后粘贴到主控或任意会话中发送。')}
          </p>
          <div className="matter-memory-budget-panel-controls">
            <button
              type="button"
              className="matter-memory-budget-btn is-primary"
              data-testid="memory-compact-copy"
              onClick={() => void handleCopy()}
            >
              {copyStatus === 'copied'
                ? isEn
                  ? 'Copied prompt'
                  : '已复制整理指令'
                : isEn
                  ? 'Copy compaction prompt'
                  : '一键复制整理指令'}
            </button>
            {scope === 'matter' && onCreateCoordinator && !errorText && (
              <button
                type="button"
                className="matter-memory-budget-btn is-quiet"
                data-testid="memory-compact-create-coord"
                onClick={onCreateCoordinator}
              >
                {isEn ? 'New coordinator' : '新建主控会话'}
              </button>
            )}
          </div>
          {copyStatus !== 'idle' && (
            <p
              className="matter-memory-budget-copy-status"
              data-testid="memory-compact-copy-status"
            >
              {copyStatus === 'copied'
                ? isEn
                  ? 'Prompt copied to clipboard. Review and paste into any coordinator session.'
                  : '已复制到剪贴板，可粘贴到任意主控会话中审阅后发送。'
                : isEn
                  ? 'Clipboard access was blocked by the browser.'
                  : '浏览器限制了剪贴板写入，请检查权限后重试。'}
            </p>
          )}
        </div>
      )}
    </section>
  );
}
