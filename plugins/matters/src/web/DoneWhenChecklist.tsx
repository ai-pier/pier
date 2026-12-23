import { useState } from 'react';
import { PierSelect } from '../../../../packages/react/src/primitives/PierSelect.tsx';
import {
  summarizeDoneWhen,
  type DoneWhenItem,
  type DoneWhenItemUpdate,
  type DoneWhenStatus,
} from '../done-when.ts';
import type { Matter, MatterDelegation } from '../model.ts';
import {
  formatStallDuration,
  resolveEffectiveStallTimeoutMs,
  stallTimeoutPresetsMs,
} from '../stall-watchdog-model.ts';

const STATUS_CYCLE: Record<DoneWhenStatus, DoneWhenStatus> = {
  pending: 'passed',
  passed: 'failed',
  failed: 'skipped',
  skipped: 'pending',
};

const STATUS_SYMBOL: Record<DoneWhenStatus, string> = {
  pending: '○',
  passed: '✓',
  failed: '✕',
  skipped: '–',
};

function statusLabel(status: DoneWhenStatus, isEn: boolean): string {
  if (isEn) {
    if (status === 'passed') return 'Passed';
    if (status === 'failed') return 'Failed';
    if (status === 'skipped') return 'Skipped';
    return 'Pending';
  }
  if (status === 'passed') return '已通过';
  if (status === 'failed') return '未通过';
  if (status === 'skipped') return '已跳过';
  return '待核销';
}

export function parseMultilineDoneWhen(raw: string): string[] {
  return raw
    .split(/\r?\n/)
    .map((line) => line.replace(/^\s*(?:[-*•]|\d+[.)])\s*/, '').trim())
    .filter(Boolean);
}

export function StallTimeoutSelect({
  value,
  allowInherit = false,
  matterDefaultMs = 0,
  isEn,
  testId,
  ariaLabel,
  onChange,
}: {
  /** undefined means inherit (when allowInherit=true) or off (0). */
  value: number | undefined;
  allowInherit?: boolean;
  matterDefaultMs?: number;
  isEn: boolean;
  testId?: string;
  ariaLabel?: string;
  onChange: (next: number | undefined) => void;
}) {
  const encoded = allowInherit && value === undefined ? 'inherit' : String(value ?? 0);
  const presetValues = new Set<number>(stallTimeoutPresetsMs);
  const options: Array<{ value: string; label: string }> = [];

  if (allowInherit) {
    const inheritLabel =
      matterDefaultMs > 0
        ? isEn
          ? `Inherit matter (${formatStallDuration(matterDefaultMs, true)})`
          : `继承事项默认（${formatStallDuration(matterDefaultMs, false)}）`
        : isEn
          ? 'Inherit matter (Off)'
          : '继承事项默认（关闭）';
    options.push({ value: 'inherit', label: inheritLabel });
  }

  for (const preset of stallTimeoutPresetsMs) {
    options.push({
      value: String(preset),
      label: preset === 0 ? (isEn ? 'Off' : '关闭') : formatStallDuration(preset, isEn),
    });
  }

  if (value !== undefined && value > 0 && !presetValues.has(value)) {
    options.push({
      value: String(value),
      label: formatStallDuration(value, isEn),
    });
  }

  const label = ariaLabel ?? (isEn ? 'Stall watchdog timeout' : '无进展卡死巡检超时');

  return (
    <PierSelect
      ariaLabel={label}
      title={label}
      testId={testId}
      locale={isEn ? 'en' : 'zh'}
      value={encoded}
      options={options}
      onChange={(next) => {
        if (next === 'inherit') {
          onChange(undefined);
          return;
        }
        const parsed = Number.parseInt(next, 10);
        onChange(Number.isNaN(parsed) ? 0 : parsed);
      }}
    />
  );
}

export function DelegationStallBadge({
  delegation,
  matter,
  isEn,
}: {
  delegation: MatterDelegation;
  matter?: Pick<Matter, 'policy'>;
  isEn: boolean;
}) {
  const alertCount = delegation.stallWatchdog?.alertCount ?? 0;
  const effectiveTimeoutMs = resolveEffectiveStallTimeoutMs(delegation, matter);

  if (alertCount > 0) {
    const titleParts = [
      isEn
        ? `No substantive progress detected (${alertCount} alert(s))`
        : `已触发无进展巡检告警 ${alertCount} 次`,
      delegation.stallWatchdog?.lastProgressAt
        ? `${isEn ? 'Last progress' : '最近实质进展'}: ${delegation.stallWatchdog.lastProgressAt}`
        : '',
      delegation.stallWatchdog?.lastAlertAt
        ? `${isEn ? 'Last alert' : '最近告警'}: ${delegation.stallWatchdog.lastAlertAt}`
        : '',
    ].filter(Boolean);
    return (
      <span
        className="matter-stall-badge is-alert"
        data-testid={`delegation-stall-badge-${delegation.id}`}
        data-stall-state="alert"
        title={titleParts.join(' · ')}
      >
        {isEn ? `Stalled ×${alertCount}` : `无进展告警 ×${alertCount}`}
      </span>
    );
  }

  if (effectiveTimeoutMs > 0 && delegation.status === 'active') {
    const duration = formatStallDuration(effectiveTimeoutMs, isEn);
    return (
      <span
        className="matter-stall-badge is-watching"
        data-testid={`delegation-stall-badge-${delegation.id}`}
        data-stall-state="watching"
        title={
          isEn ? `Stall watchdog active (${duration})` : `已启用无进展巡检（超时 ${duration}）`
        }
      >
        {isEn ? `Watchdog ${duration}` : `巡检 ${duration}`}
      </span>
    );
  }

  return null;
}

export function DoneWhenChecklist({
  delegationId,
  items,
  disabled = false,
  isEn,
  onUpdate,
}: {
  delegationId: string;
  items: readonly DoneWhenItem[] | undefined;
  disabled?: boolean;
  isEn: boolean;
  onUpdate: (delegationId: string, update: DoneWhenItemUpdate) => void;
}) {
  const [editingEvidenceId, setEditingEvidenceId] = useState<string | null>(null);
  const [evidenceDraft, setEvidenceDraft] = useState('');

  if (!items || items.length === 0) return null;
  const summary = summarizeDoneWhen(items);
  const progressPct = summary.total > 0 ? Math.round((summary.resolved / summary.total) * 100) : 0;

  return (
    <div className="matter-done-when" data-testid={`delegation-done-when-${delegationId}`}>
      <div className="matter-done-when-head">
        <span className="matter-done-when-title">{isEn ? 'Done when' : '验收清单'}</span>
        <span
          className="matter-done-when-count"
          data-testid={`delegation-done-when-count-${delegationId}`}
        >
          {summary.passed}/{summary.total}
          {summary.failed > 0
            ? isEn
              ? ` · ${summary.failed} failed`
              : ` · ${summary.failed} 未通过`
            : ''}
        </span>
        <div className="matter-done-when-bar" aria-hidden="true">
          <span className="matter-done-when-bar-fill" style={{ width: `${progressPct}%` }} />
        </div>
      </div>

      <ul className="matter-done-when-list">
        {items.map((item) => {
          const nextStatus = STATUS_CYCLE[item.status];
          const isEditingEvidence = editingEvidenceId === item.id;
          return (
            <li
              key={item.id}
              className={`matter-done-when-item is-${item.status}`}
              data-testid={`done-when-item-${item.id}`}
              data-status={item.status}
            >
              <div className="matter-done-when-row">
                <button
                  type="button"
                  className={`matter-done-when-toggle is-${item.status}`}
                  data-testid={`done-when-toggle-${item.id}`}
                  disabled={disabled}
                  aria-label={
                    isEn
                      ? `Mark "${item.text}" as ${statusLabel(nextStatus, true)}`
                      : `将「${item.text}」切换为${statusLabel(nextStatus, false)}`
                  }
                  title={
                    isEn
                      ? `Click to switch to ${statusLabel(nextStatus, true)}`
                      : `点击切换为：${statusLabel(nextStatus, false)}`
                  }
                  onClick={() => onUpdate(delegationId, { id: item.id, status: nextStatus })}
                >
                  {STATUS_SYMBOL[item.status]}
                </button>
                <span className="matter-done-when-text">{item.text}</span>
                <span className={`matter-done-when-status is-${item.status}`}>
                  {statusLabel(item.status, isEn)}
                </span>
                <button
                  type="button"
                  className="quiet-link-btn matter-done-when-ev-btn"
                  data-testid={`done-when-evidence-btn-${item.id}`}
                  disabled={disabled}
                  onClick={() => {
                    if (isEditingEvidence) {
                      setEditingEvidenceId(null);
                      setEvidenceDraft('');
                    } else {
                      setEditingEvidenceId(item.id);
                      setEvidenceDraft(item.evidence ?? '');
                    }
                  }}
                >
                  {item.evidence ? (isEn ? 'Edit note' : '改留证') : isEn ? 'Evidence' : '留证'}
                </button>
              </div>

              {item.evidence && !isEditingEvidence && (
                <p
                  className="matter-done-when-evidence"
                  data-testid={`done-when-evidence-text-${item.id}`}
                >
                  {item.evidence}
                </p>
              )}

              {isEditingEvidence && (
                <form
                  className="matter-done-when-ev-form"
                  onSubmit={(e) => {
                    e.preventDefault();
                    onUpdate(delegationId, {
                      id: item.id,
                      evidence: evidenceDraft.trim() || null,
                    });
                    setEditingEvidenceId(null);
                    setEvidenceDraft('');
                  }}
                >
                  <input
                    type="text"
                    maxLength={500}
                    data-testid={`done-when-evidence-input-${item.id}`}
                    placeholder={
                      isEn
                        ? 'Verification evidence or note…'
                        : '输入核销留证说明（如测试命令/结论）…'
                    }
                    value={evidenceDraft}
                    onChange={(e) => setEvidenceDraft(e.target.value)}
                  />
                  <div className="matter-done-when-ev-actions">
                    <button
                      type="submit"
                      className="btn btn-primary"
                      data-testid={`done-when-evidence-save-${item.id}`}
                      disabled={disabled}
                    >
                      {isEn ? 'Save' : '保存'}
                    </button>
                    <button
                      type="button"
                      className="quiet-link-btn"
                      onClick={() => {
                        setEditingEvidenceId(null);
                        setEvidenceDraft('');
                      }}
                    >
                      {isEn ? 'Cancel' : '取消'}
                    </button>
                  </div>
                </form>
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
}
