import type { StepStatus } from '@ai-pier/core';

/**
 * Single semantic owner for notice state wording.
 *
 * A notice is an orthogonal pair: `title` names the subject of the notice and
 * `status` owns the machine-readable outcome state. The chip renders this label;
 * the heading must never restate the same state in the title.
 */
export const noticeStatusLabels: Record<StepStatus, string> = {
  running: '执行中',
  completed: '已完成',
  failed: '失败',
  interrupted: '已中断',
  unknown: '状态未知',
};

export function noticeStatusLabel(status: StepStatus): string {
  return noticeStatusLabels[status];
}

export interface NoticeHeading {
  /** Subject label rendered in the heading's <strong>. */
  label: string;
  /** Canonical state owner; undefined when the notice carries no status. */
  status?: StepStatus;
  /** True only for a recognized frozen legacy producer payload. */
  legacy: boolean;
}

// Historical compatibility, centralized at this one boundary.
//
// Pier <= 0.15.8 Codex outcome notices composed the canonical state word into
// the title ("本轮执行失败" / "本轮已中断") while also carrying `status`, so
// the shared heading read the state twice once the status chip rendered. The
// producer now emits the orthogonal subject label "本轮执行". Persisted and
// federated 0.15.8 payloads still contain the exact frozen titles below; match
// them by exact equality only (never prefix/suffix/regex/fuzzy inference) and
// only when the explicit `status` agrees. Any mismatch means the string is an
// unrelated custom notice and is preserved verbatim.
//
// Exit condition: delete this table and the `legacy` marker after the fix ships
// and one supported upgrade/retention window has passed with no 0.15.8 outcome
// payloads still served (verify against current event stores and federated
// peers before removal).
const legacyOutcomeTitles: Readonly<Record<string, { label: string; status: StepStatus }>> = {
  本轮执行失败: { label: '本轮执行', status: 'failed' },
  本轮已中断: { label: '本轮执行', status: 'interrupted' },
};

export function resolveNoticeHeading(notice: {
  title: string;
  status?: StepStatus;
}): NoticeHeading {
  if (notice.status) {
    const legacy = legacyOutcomeTitles[notice.title];
    if (legacy && legacy.status === notice.status) {
      return { label: legacy.label, status: notice.status, legacy: true };
    }
  }
  return { label: notice.title, status: notice.status, legacy: false };
}
