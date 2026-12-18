import { earliestWaitSince, type ActivityWaitItem, type ActivityWaitKind } from '@ai-pier/core';

export type WaitLocale = 'zh' | 'en';

export interface WaitGroupView {
  kind: ActivityWaitKind;
  count: number;
  labels: readonly string[];
  since?: string;
}

export interface WaitingPresentation {
  /** Primary localized headline, e.g. `等待子代理 · Reviewer（1 个进行中）`. */
  headline: string;
  /** Accessible description including every waited actor. */
  description: string;
  groups: readonly WaitGroupView[];
  total: number;
  start?: number;
}

const kindNouns: Record<WaitLocale, Record<ActivityWaitKind, string>> = {
  zh: { subagent: '子代理', task: '后台任务', timer: '定时器', thread: '线程' },
  en: { subagent: 'subagent', task: 'background task', timer: 'timer', thread: 'thread' },
};

function plural(noun: string, count: number, locale: WaitLocale): string {
  if (locale === 'zh' || count === 1) return noun;
  return noun === 'timer' ? 'timers' : noun === 'thread' ? 'threads' : noun + 's';
}

function groupLabels(items: readonly ActivityWaitItem[], kind: ActivityWaitKind): string[] {
  const seen = new Set<string>();
  const labels: string[] = [];
  for (const item of items) {
    if (item.kind !== kind || !item.label) continue;
    if (seen.has(item.label)) continue;
    seen.add(item.label);
    labels.push(item.label);
  }
  return labels;
}

function groupSince(
  items: readonly ActivityWaitItem[],
  kind: ActivityWaitKind,
): string | undefined {
  return earliestWaitSince(items.filter((item) => item.kind === kind));
}

export function waitingPresentation(
  waiting: readonly ActivityWaitItem[] | undefined | null,
  locale: WaitLocale = 'zh',
): WaitingPresentation | undefined {
  if (!waiting || waiting.length === 0) return undefined;
  const kinds: ActivityWaitKind[] = ['subagent', 'task', 'thread', 'timer'];
  const groups: WaitGroupView[] = [];
  let total = 0;
  for (const kind of kinds) {
    const items = waiting.filter((item) => item.kind === kind);
    if (items.length === 0) continue;
    const count = items.reduce((sum, item) => sum + (item.count ?? 1), 0);
    total += count;
    groups.push({
      kind,
      count,
      labels: groupLabels(waiting, kind),
      since: groupSince(waiting, kind),
    });
  }
  if (groups.length === 0) return undefined;

  const primary = groups[0];
  const noun = plural(kindNouns[locale][primary.kind], primary.count, locale);
  const verb = locale === 'en' ? 'Waiting for ' : '等待';
  let headline = verb + noun;
  const singleLabel = primary.count === 1 ? primary.labels[0] : undefined;
  if (singleLabel) headline += ' · ' + singleLabel;
  if (primary.count > 1) {
    headline += locale === 'zh' ? `（${primary.count} 个进行中）` : ` (${primary.count} running)`;
  }

  const descriptions = groups.map((group) => {
    const name = plural(kindNouns[locale][group.kind], group.count, locale);
    const amount = locale === 'zh' ? `${group.count} 个${name}` : `${group.count} ${name}`;
    const labels = group.labels.length
      ? `: ${group.labels.join(locale === 'zh' ? '、' : ', ')}`
      : '';
    return amount + labels;
  });
  const startIso = earliestWaitSince(waiting);
  const start = startIso ? Date.parse(startIso) : NaN;
  return {
    headline,
    description: descriptions.join(locale === 'zh' ? '；' : '; '),
    groups,
    total,
    start: Number.isFinite(start) ? start : undefined,
  };
}

export function waitKindLabel(kind: ActivityWaitKind, locale: WaitLocale, count = 1): string {
  return plural(kindNouns[locale][kind], count, locale);
}

export function resolveWaitLocale(locale?: WaitLocale): WaitLocale {
  if (locale) return locale;
  if (
    typeof document !== 'undefined' &&
    document.documentElement.lang.toLowerCase().startsWith('en')
  )
    return 'en';
  return 'zh';
}
