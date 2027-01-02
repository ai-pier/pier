import type { CaptainDigestAction, CaptainDigestActor } from '../model.ts';
import type { CaptainLocale } from './i18n.ts';

export interface CaptainDigestLedgerCopy {
  digestTabActions: (count: number) => string;
  digestTabAll: (count: number) => string;
  digestActionsEmpty: string;
  digestSwitchToAll: string;
  digestBasisInlinePrefix: string;
  digestDetailOutcomeLabel: string;
  digestDetailBasisLabel: string;
  digestViewOriginalSession: string;
  digestExpandRow: string;
  digestCollapseRow: string;
  digestBadgeLabel: (actor: CaptainDigestActor, action: CaptainDigestAction) => string;
  digestActionsTruncatedHint: (shown: number, total: number) => string;
}

const ZH_ACTORS: Readonly<Record<CaptainDigestActor, string>> = {
  user: '我',
  captain: '船长',
  auto: '自动',
};

const ZH_ACTIONS: Readonly<Record<CaptainDigestAction, string>> = {
  decided: '已拍板',
  dispatched: '已派发',
  archived: '已归档',
  dismissed: '已关闭',
  snoozed: '已暂缓',
  handed_off: '已转交',
  raised: '已提卡',
  ops: '已运维',
  completed: '已完成',
  progress: '进展',
};

const EN_ACTORS: Readonly<Record<CaptainDigestActor, string>> = {
  user: 'Me',
  captain: 'Captain',
  auto: 'Auto',
};

const EN_ACTIONS: Readonly<Record<CaptainDigestAction, string>> = {
  decided: 'Decided',
  dispatched: 'Dispatched',
  archived: 'Archived',
  dismissed: 'Dismissed',
  snoozed: 'Snoozed',
  handed_off: 'Handed off',
  raised: 'Raised',
  ops: 'Ops',
  completed: 'Completed',
  progress: 'Progress',
};

const ZH_DIGEST_COPY: CaptainDigestLedgerCopy = {
  digestTabActions: (n) => (n > 0 ? `处置记录 (${n})` : '处置记录'),
  digestTabAll: (n) => `全部流水 (${n})`,
  digestActionsEmpty: '今日暂无人工或船长处置记录',
  digestSwitchToAll: '查看全部流水',
  digestBasisInlinePrefix: '依据：',
  digestDetailOutcomeLabel: '处理结果',
  digestDetailBasisLabel: '触发依据',
  digestViewOriginalSession: '看原会话 ›',
  digestExpandRow: '展开详情',
  digestCollapseRow: '收起详情',
  digestBadgeLabel: (actor, action) =>
    `${ZH_ACTORS[actor] ?? '自动'} · ${ZH_ACTIONS[action] ?? '进展'}`,
  digestActionsTruncatedHint: (shown, total) =>
    `已展示最新 ${shown} 条，今日共 ${total} 条处置记录`,
};

const EN_DIGEST_COPY: CaptainDigestLedgerCopy = {
  digestTabActions: (n) => (n > 0 ? `Disposals (${n})` : 'Disposals'),
  digestTabAll: (n) => `All (${n})`,
  digestActionsEmpty: 'No user or Captain disposals yet today.',
  digestSwitchToAll: 'View all activity',
  digestBasisInlinePrefix: 'Basis: ',
  digestDetailOutcomeLabel: 'Outcome',
  digestDetailBasisLabel: 'Trigger basis',
  digestViewOriginalSession: 'View session ›',
  digestExpandRow: 'Expand details',
  digestCollapseRow: 'Collapse details',
  digestBadgeLabel: (actor, action) =>
    `${EN_ACTORS[actor] ?? 'Auto'} · ${EN_ACTIONS[action] ?? 'Progress'}`,
  digestActionsTruncatedHint: (shown, total) =>
    `Showing latest ${shown} of ${total} disposals today`,
};

export function getCaptainDigestLedgerCopy(locale: CaptainLocale): CaptainDigestLedgerCopy {
  return locale === 'en' ? EN_DIGEST_COPY : ZH_DIGEST_COPY;
}
