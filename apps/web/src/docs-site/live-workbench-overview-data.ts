import type { UiLocale } from '../i18n.tsx';
import { getLiveMatter, type Localized, type MatterKey } from './live-workbench-data.ts';

/**
 * Stage ⑥ "Overview" — a single 5-second "shows up when you need it" moment.
 * Two Matters each have one pending decision; the Overview only exists while
 * that backlog exists. No configuration, no rules, no extra concepts.
 */

export interface OverviewOption {
  readonly id: string;
  readonly label: Localized;
  /** Lower-case keywords (any locale) that pick this option from a one-line reply. */
  readonly keywords: readonly string[];
}

export interface OverviewCardSpec {
  readonly matterId: MatterKey;
  readonly matterTitle: Localized;
  readonly question: Localized;
  readonly context: Localized;
  readonly options: readonly OverviewOption[];
}

export type OverviewDecisions = Readonly<Record<MatterKey, string | null>>;

export const OVERVIEW_EMPTY_DECISIONS: OverviewDecisions = { matter_a: null, matter_b: null };

export const OVERVIEW_CARDS: readonly OverviewCardSpec[] = [
  {
    matterId: 'matter_a',
    matterTitle: getLiveMatter('matter_a').title,
    question: { zh: '灰度上线节奏待拍板', en: 'Rollout pace needs your call' },
    context: { zh: 'P99 42ms · 交叉复核全绿', en: 'P99 42ms · cross-review all green' },
    options: [
      {
        id: 'canary-10',
        label: { zh: '先灰度 10%', en: 'Canary 10% first' },
        keywords: ['灰度', '10%', 'canary'],
      },
      {
        id: 'full-rollout',
        label: { zh: '直接全量', en: 'Go full rollout' },
        keywords: ['全量', 'full'],
      },
    ],
  },
  {
    matterId: 'matter_b',
    matterTitle: getLiveMatter('matter_b').title,
    question: { zh: '一页纸对外口径待定稿', en: 'One-pager messaging needs sign-off' },
    context: {
      zh: '脱敏版已就绪 · 仅引用一手数据',
      en: 'Redacted draft ready · first-hand data only',
    },
    options: [
      {
        id: 'redacted-final',
        label: { zh: '按脱敏版定稿', en: 'Finalize redacted draft' },
        keywords: ['脱敏', 'redacted'],
      },
      {
        id: 'more-compare',
        label: { zh: '再补两组对比', en: 'Add two more comparisons' },
        keywords: ['补', '对比', 'comparison', 'more'],
      },
    ],
  },
];

export const OVERVIEW_LEAD_UPDATES: ReadonlyArray<{
  readonly matterId: MatterKey;
  readonly text: Localized;
}> = [
  {
    matterId: 'matter_a',
    text: {
      zh: '交叉复核全绿，灰度方案已就绪，等你拍板上线节奏。',
      en: 'Cross-review is green and the rollout plan is ready. Waiting on your call.',
    },
  },
  {
    matterId: 'matter_b',
    text: {
      zh: '一页纸脱敏版已出，等你定稿对外口径。',
      en: 'The redacted one-pager is ready. Waiting on your sign-off.',
    },
  },
];

export const OVERVIEW_COPY = {
  title: { zh: '总览', en: 'Overview' },
  openButton: { zh: '打开总览', en: 'Open Overview' },
  restoreButton: { zh: '还原隐藏态', en: 'Restore hidden state' },
  quote: {
    zh: '刚来的时候你甚至看不到它，不用担心要学一堆新概念；它会在需要的时候出现。',
    en: "You won't even see it on day one—no extra concepts to learn. It simply shows up when you need it.",
  },
  prefillButton: { zh: '一键预填', en: 'Prefill' },
  prefillSentence: {
    zh: '网关先灰度 10%，Q1 简报按脱敏版直接定稿',
    en: 'Gateway canary 10% first, finalize the Q1 brief as the redacted draft',
  },
  batchPlaceholder: {
    zh: '一句话同时拍板两张卡…',
    en: 'Decide both cards in one line…',
  },
  batchSend: { zh: '一起拍板', en: 'Decide all' },
  batchUnmatched: {
    zh: '没认出要拍哪张卡，点「一键预填」试试。',
    en: "Couldn't match a card — try Prefill.",
  },
  replay: { zh: '再体验一次', en: 'Replay' },
  lead: { zh: '主控', en: 'Lead' },
  synced: { zh: '已同步', en: 'Synced' },
} as const satisfies Record<string, Localized>;

export function pendingOverviewCount(decisions: OverviewDecisions): number {
  return OVERVIEW_CARDS.filter((card) => decisions[card.matterId] === null).length;
}

export function overviewHintText(locale: UiLocale, pending: number): string {
  return locale === 'en'
    ? `${pending} matters have pending decisions waiting. Handle them together in Overview?`
    : `有 ${pending} 个事项等你拍板，在『总览』里一起处理？`;
}

export function overviewPendingLabel(locale: UiLocale, pending: number): string {
  return locale === 'en' ? `${pending} pending` : `${pending} 张待拍板`;
}

export function overviewMatterBadge(locale: UiLocale): string {
  return locale === 'en' ? '1 pending' : '1 待拍板';
}

export function overviewDecidedText(locale: UiLocale, optionLabel: string): string {
  return locale === 'en'
    ? `Decided: ${optionLabel} · synced back to its lead`
    : `已拍板：${optionLabel} · 已同步回原主控`;
}

export function overviewDoneText(locale: UiLocale): string {
  const total = OVERVIEW_CARDS.length;
  return locale === 'en'
    ? `${total} matters synced back to their own leads · all clear`
    : `${total} 个事项已同步回各自原主控 · 全部清空`;
}

export function findOverviewOption(
  matterId: MatterKey,
  optionId: string | null,
): OverviewOption | undefined {
  if (!optionId) return undefined;
  return OVERVIEW_CARDS.find((card) => card.matterId === matterId)?.options.find(
    (option) => option.id === optionId,
  );
}

export function decideOverviewCard(
  decisions: OverviewDecisions,
  matterId: MatterKey,
  optionId: string,
): OverviewDecisions {
  if (decisions[matterId] !== null) return decisions;
  if (!findOverviewOption(matterId, optionId)) return decisions;
  return { ...decisions, [matterId]: optionId };
}

/**
 * Resolve a one-line reply into decisions for still-pending cards.
 * A card is decided only when exactly one of its options matches, so an
 * ambiguous sentence never silently picks a side. Returns `null` when the
 * sentence decides nothing.
 */
export function applyOverviewSentence(
  decisions: OverviewDecisions,
  sentence: string,
): OverviewDecisions | null {
  const text = sentence.trim().toLowerCase();
  if (!text) return null;
  let next = decisions;
  for (const card of OVERVIEW_CARDS) {
    if (next[card.matterId] !== null) continue;
    const matched = card.options.filter((option) =>
      option.keywords.some((keyword) => text.includes(keyword)),
    );
    if (matched.length === 1) next = { ...next, [card.matterId]: matched[0].id };
  }
  return next === decisions ? null : next;
}
