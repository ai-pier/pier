import type { StepStatus } from '@ai-pier/core';

/**
 * Single semantic owner for notice state wording.
 *
 * A notice is an orthogonal pair: `title` names the subject of the notice and
 * `status` owns the machine-readable outcome state. The chip renders this label;
 * the visual heading must never restate the same state twice.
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
  /** True only when the title was decomposed through the exact contract table. */
  decomposed: boolean;
}

// Single boundary for the Codex turn-outcome title contract.
//
// The producer keeps the complete state phrase in BOTH message.text and
// presentation.title ("本轮执行失败" / "本轮已中断"), because title is also the
// standalone plain-text summary consumed by agent-view's compactText and by raw
// message readers. The rich heading instead lets `status` own the state chip;
// these exact composed phrases are decomposed into the orthogonal subject so the
// state is rendered and announced exactly once.
//
// The same frozen strings are the Pier <= 0.15.8 historical payloads, so this
// table covers persisted and federated samples as well. Match by exact equality
// only (never prefix/suffix/regex/fuzzy inference) and only when the explicit
// `status` agrees. Any mismatch means the string is an unrelated custom notice
// and is preserved verbatim.
//
// Exit condition: delete this table once the producer emits an explicit
// orthogonal subject (or equivalent structured heading field) and one supported
// upgrade/retention window has passed with no composed-title outcome payloads
// still served (verify current event stores and federated peers before removal).
const composedOutcomeTitles: Readonly<Record<string, { label: string; status: StepStatus }>> = {
  本轮执行失败: { label: '本轮执行', status: 'failed' },
  本轮已中断: { label: '本轮执行', status: 'interrupted' },
};

export function resolveNoticeHeading(notice: {
  title: string;
  status?: StepStatus;
}): NoticeHeading {
  if (notice.status) {
    const match = composedOutcomeTitles[notice.title];
    if (match && match.status === notice.status) {
      return { label: match.label, status: notice.status, decomposed: true };
    }
  }
  return { label: notice.title, status: notice.status, decomposed: false };
}
