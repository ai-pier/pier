import type { BubblePresentation } from '@ai-pier/core/plugin';
import type { UiLocale } from '../../i18n.tsx';
import type { LiveSimMessage, LiveTreeNode, Localized } from '../live-workbench-data.ts';

export type RetroTagId = 'decision' | 'benchmark' | 'action';

export interface RetroWallItem {
  readonly id: string;
  readonly tag: RetroTagId;
  readonly title: Localized;
  readonly excerpt: Localized;
  readonly sourceLabel: Localized;
  readonly createdAtLabel: Localized;
}

export interface RetroTagSpec {
  readonly id: RetroTagId;
  readonly label: Localized;
  readonly capsule: Localized;
  readonly tone: 'accent' | 'good' | 'warn';
}

export const RETRO_PLUGIN_ID = 'pier-plugin-retro-wall';

export const RETRO_TAGS: readonly RetroTagSpec[] = [
  {
    id: 'decision',
    label: { zh: '结论', en: 'Decision' },
    capsule: { zh: '★ 关键结论', en: '★ Key Decision' },
    tone: 'accent',
  },
  {
    id: 'benchmark',
    label: { zh: '基准', en: 'Benchmark' },
    capsule: { zh: '⚡ 实测基准', en: '⚡ Verified Benchmark' },
    tone: 'good',
  },
  {
    id: 'action',
    label: { zh: '行动项', en: 'Action' },
    capsule: { zh: '✓ 待办行动', en: '✓ Action Item' },
    tone: 'warn',
  },
];

export function getRetroTagSpec(id: RetroTagId): RetroTagSpec {
  return RETRO_TAGS.find((t) => t.id === id) ?? RETRO_TAGS[0];
}

export function classifyRetroTag(text: string): RetroTagId | null {
  const lower = text.toLowerCase();
  if (
    /p99|42ms|95\.1%|1,005|压测|基准|缓存命中|benchmark|latency|cache hit|54\.5%/.test(lower) &&
    !/行动项|待办|checklist|next step|follow-up/.test(lower)
  ) {
    return 'benchmark';
  }
  if (/行动项|待办|收尾|灰度|回滚|checklist|action item|next step|rollout|canary/.test(lower)) {
    return 'action';
  }
  if (/结论|拍板|决策|复核通过|归档|conclusion|decision|passed|sign-off|ready/.test(lower)) {
    return 'decision';
  }
  return null;
}

/**
 * Pure bubble transformer matching `PierWebPluginHost.registerBubbleTransformer`.
 * Inspects message text for conclusion/benchmark/action markers and emits colored pills.
 */
export function transformRetroBubble(text: string, locale: UiLocale): BubblePresentation {
  const tagId = classifyRetroTag(text);
  if (!tagId) return { text };
  const spec = getRetroTagSpec(tagId);
  return {
    text,
    pills: [
      {
        label: spec.capsule[locale],
        title:
          locale === 'en'
            ? `Tagged by ${RETRO_PLUGIN_ID} via registerBubbleTransformer`
            : `由 ${RETRO_PLUGIN_ID} 通过 registerBubbleTransformer 实时识别`,
        tone: spec.tone,
      },
    ],
  };
}

export function createInitialRetroWallItems(): RetroWallItem[] {
  return [
    {
      id: 'retro-seed-bench',
      tag: 'benchmark',
      title: {
        zh: '按块即时 flush 压测达标',
        en: 'Per-chunk flush benchmark passed',
      },
      excerpt: {
        zh: '订单回调 P99 从 188ms 降至 42ms，缓存读命中稳居 95.1%–96.7%，弱网零丢帧。',
        en: 'Callback P99 dropped from 188ms to 42ms with 95.1%–96.7% prompt-cache hit and zero drops.',
      },
      sourceLabel: { zh: '星海网关 · 历史复盘', en: 'Starlight · Prior Recap' },
      createdAtLabel: { zh: '刚刚', en: 'Just now' },
    },
  ];
}

export function createStage5Nodes(pluginEnabled: boolean): LiveTreeNode[] {
  return [
    {
      id: 'coord',
      title: { zh: '主控 · 星海网关', en: 'Lead · Starlight' },
      badge: pluginEnabled
        ? { zh: '自定义插件已挂载', en: 'Plugin Active' }
        : { zh: '原生纯净态', en: 'Pure Core' },
      badgeTone: pluginEnabled ? 'info' : 'good',
      status: 'done',
      isCoordinator: true,
    },
    {
      id: 's5-review',
      title: { zh: '上线复盘与结论归档', en: 'Release Retro & Sign-Off' },
      meta: { zh: 'Mac', en: 'Mac' },
      badge: pluginEnabled ? { zh: '复盘墙就绪', en: 'Wall Ready' } : { zh: '已完成', en: 'Done' },
      badgeTone: 'good',
      status: 'done',
    },
  ];
}

export function createStage5Messages(): LiveSimMessage[] {
  return [
    {
      id: 's5-user',
      role: 'user',
      text: {
        zh: '把这轮星海网关优化的核心结论、压测基准和上线前行动项整理好，方便团队复盘。',
        en: 'Summarize our Starlight Gateway decisions, verified benchmarks, and rollout action items for the team retro.',
      },
    },
    {
      id: 's5-decision',
      role: 'coordinator',
      senderLabel: { zh: '主控 · 结论归档', en: 'Lead · Decision' },
      text: {
        zh: '【结论】星海网关 v2.0 交叉复核全部通过：去除 64KB 缓冲攒包后首屏响应稳定，可按计划直接放量上线。',
        en: '[Decision] Starlight Gateway v2.0 cross-model review passed with zero blockers — removing the 64KB frame buffer stabilized first paint and cleared full launch.',
      },
      badges: [{ zh: '复核通过', en: 'Review Passed', tone: 'good' }],
    },
    {
      id: 's5-action',
      role: 'coordinator',
      senderLabel: { zh: '主控 · 行动项', en: 'Lead · Action' },
      text: {
        zh: '【行动项】灰度 25% 后 30 分钟自动巡检错误率与 P99 波动，确认无回滚信号即全量收尾并归档发布说明。',
        en: '[Action Item] Run a 30-minute post-canary health check on error rate and P99 latency; once clear, promote to 100% and archive release notes.',
      },
      badges: [{ zh: '上线清单', en: 'Checklist', tone: 'info' }],
    },
  ];
}

export function buildRetroItemFromMessage(
  id: string,
  text: string,
  sourceLabel: Localized,
  fallbackTitle: Localized,
): RetroWallItem {
  const tag = classifyRetroTag(text) ?? 'decision';
  const cleaned = text
    .replace(/^\s*\|?(?:\s*:?-+:?\s*\|)+\s*$/gm, ' ')
    .replace(/\|/g, ' · ')
    .replace(/\*\*/g, '')
    .replace(/^(\s*【[^】]+】\s*|\s*\[[^\]]+\]\s*)/, '')
    .replace(/(?:\s*·\s*){2,}/g, ' · ')
    .replace(/\s+/g, ' ')
    .trim();
  const excerptText = cleaned.length > 120 ? cleaned.slice(0, 120).trimEnd() + '…' : cleaned;
  const shortTitle = cleaned.length > 34 ? cleaned.slice(0, 34).trimEnd() + '…' : cleaned;
  return {
    id,
    tag,
    title: {
      zh: shortTitle || fallbackTitle.zh,
      en: shortTitle || fallbackTitle.en,
    },
    excerpt: {
      zh: excerptText || text,
      en: excerptText || text,
    },
    sourceLabel,
    createdAtLabel: { zh: '已收藏', en: 'Pinned' },
  };
}

export function buildRetroItemFromLocalizedMessage(msg: LiveSimMessage): RetroWallItem {
  const tag = classifyRetroTag(msg.text.en + ' ' + msg.text.zh) ?? 'decision';
  const stripPrefix = (raw: string) => raw.replace(/^(【[^】]+】\s*|\[[^\]]+\]\s*)/, '').trim();
  const zhClean = stripPrefix(msg.text.zh);
  const enClean = stripPrefix(msg.text.en);
  return {
    id: `retro-${msg.id}`,
    tag,
    title: {
      zh: zhClean.length > 22 ? zhClean.slice(0, 22) + '…' : zhClean,
      en: enClean.length > 42 ? enClean.slice(0, 42) + '…' : enClean,
    },
    excerpt: { zh: zhClean, en: enClean },
    sourceLabel: msg.senderLabel ?? { zh: '主控消息', en: 'Lead Message' },
    createdAtLabel: { zh: '已收藏', en: 'Pinned' },
  };
}

export function formatRetroWallMarkdown(items: readonly RetroWallItem[], locale: UiLocale): string {
  const heading =
    locale === 'en'
      ? '# Retro Wall Summary (pier-plugin-retro-wall)'
      : '# 复盘收藏墙摘要（pier-plugin-retro-wall）';
  if (items.length === 0) {
    return `${heading}\n\n${locale === 'en' ? '_No saved items yet._' : '_暂未收藏条目。_'}`;
  }
  const lines = items.map((item) => {
    const spec = getRetroTagSpec(item.tag);
    return `- **[${spec.label[locale]}]** ${item.excerpt[locale]} _(${item.sourceLabel[locale]})_`;
  });
  return `${heading}\n\n${lines.join('\n')}`;
}

export const RETRO_WALL_PLUGIN_SOURCE: Record<UiLocale, string> = {
  zh: `import type { PierPlugin } from '@ai-pier/core';
import type { PierWebPluginHost } from '@ai-pier/core/plugin';

// 1. 声明自定义插件，本地安装：pier plugin add ./my-plugin
export const plugin: PierPlugin = {
  protocolVersion: 1,
  id: 'pier-plugin-retro-wall',
  name: '复盘收藏墙 + 自定义主题',
  web: { entryFile: 'web/entry.js', cssFile: 'web/theme.css' },
};

// 2. 在 web/entry.js 中热插拔改样式、改交互、改功能
export function register(host: PierWebPluginHost) {
  const saved: { id: string; text: string }[] = [];
  const offBubble = host.registerBubbleTransformer((text) =>
    /结论|P99|行动项/.test(text)
      ? { text, pills: [{ label: '★ 关键结论', tone: 'accent' }] }
      : { text },
  );
  const offAction = host.registerMessageActionProvider(({ excerpts }) => {
    if (!excerpts.length) return [];
    return [{
      id: 'save-retro',
      icon: 'bookmark',
      label: '收进复盘墙',
      onSelect: () => {
        saved.push({ id: excerpts[0].messageIds[0], text: excerpts[0].text });
        host.openSidePaneTab('retro-wall');
      },
    }];
  });
  const offPane = host.registerSidePaneTab({
    id: 'retro-wall',
    title: '复盘收藏墙',
    isVisible: () => true,
    mount: (el) => renderRetroWall(el, saved),
  });
  return () => { offPane(); offAction(); offBubble(); };
}`,
  en: `import type { PierPlugin } from '@ai-pier/core';
import type { PierWebPluginHost } from '@ai-pier/core/plugin';

// 1. Declare your plugin, install locally: pier plugin add ./my-plugin
export const plugin: PierPlugin = {
  protocolVersion: 1,
  id: 'pier-plugin-retro-wall',
  name: 'Retro Wall + Custom Theme',
  web: { entryFile: 'web/entry.js', cssFile: 'web/theme.css' },
};

// 2. Hot-plug theme, bubble pills, message actions & side pane
export function register(host: PierWebPluginHost) {
  const saved: { id: string; text: string }[] = [];
  const offBubble = host.registerBubbleTransformer((text) =>
    /Decision|P99|Action/i.test(text)
      ? { text, pills: [{ label: '★ Key Decision', tone: 'accent' }] }
      : { text },
  );
  const offAction = host.registerMessageActionProvider(({ excerpts }) => {
    if (!excerpts.length) return [];
    return [{
      id: 'save-retro',
      icon: 'bookmark',
      label: 'Save to Retro Wall',
      onSelect: () => {
        saved.push({ id: excerpts[0].messageIds[0], text: excerpts[0].text });
        host.openSidePaneTab('retro-wall');
      },
    }];
  });
  const offPane = host.registerSidePaneTab({
    id: 'retro-wall',
    title: 'Retro Wall',
    isVisible: () => true,
    mount: (el) => renderRetroWall(el, saved),
  });
  return () => { offPane(); offAction(); offBubble(); };
}`,
};
