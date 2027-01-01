import type { UiLocale } from '../i18n.tsx';
import {
  journeyCards,
  packageMatrix,
  quickStartTabs,
  showcaseFeatures,
  type JourneyCard,
  type QuickStartTab,
  type ShowcaseFeature,
} from './catalog-landing.ts';
import type { DocsOverlayManifest } from './docs-overlay-sanitize.ts';
export {
  journeyCards,
  packageMatrix,
  quickStartTabs,
  showcaseFeatures,
  type JourneyCard,
  type QuickStartTab,
  type ShowcaseFeature,
};
export {
  mergeJourneyCards,
  mergeShowcaseFeatures,
  mergeTopologyFlowHops,
  mergeTopologyNodes,
  resolveDocImageUrl,
  sanitizeDocsOverlay,
  sanitizeHiddenDocSlugs,
  sanitizeImagesBaseUrl,
  sanitizeLandingOverrides,
  type DocsOverlayManifest,
  type OverlayDocGroup,
  type OverlayDocItem,
  type OverlayExternalLink,
  type OverlayJourneyCardPatch,
  type OverlayLandingOverrides,
  type OverlayLiveWorkbenchConfig,
  type OverlayLiveWorkbenchRule,
  type OverlayPosition,
  type OverlayQuickStartTab,
  type OverlayShowcaseFeaturePatch,
  type OverlayTopologyHopPatch,
  type OverlayTopologyNodePatch,
  type TrustCardId,
} from './docs-overlay-sanitize.ts';

export type BuiltinDocSlug =
  | 'quick-start'
  | 'zero-intrusion'
  | 'workspace'
  | 'plugins'
  | 'matters'
  | 'multi-device'
  | 'zero-server-tailscale'
  | 'api'
  | 'architecture'
  | 'runtime-extensions'
  | 'extensions'
  | 'hub-platform'
  | 'development'
  | 'changelog';

export type DocSlug = string;

export type BuiltinDocGroupId = 'start' | 'multidevice' | 'customize' | 'platform';
export type DocGroupId = string;

export interface DocGroup {
  id: DocGroupId;
  label: Record<UiLocale, string>;
}

export interface DocNavItem {
  slug: DocSlug;
  group: DocGroupId;
  title: Record<UiLocale, string>;
  summary: Record<UiLocale, string>;
  githubPath?: Record<UiLocale, string>;
  sourceUrl?: Record<UiLocale, string>;
}

export const docGroups: readonly DocGroup[] = [
  { id: 'start', label: { zh: '快速上手', en: 'Getting Started' } },
  { id: 'multidevice', label: { zh: '多设备集中与组网', en: 'Multi-Device & Networking' } },
  { id: 'customize', label: { zh: '自主定制与扩展', en: 'Customization & Extensions' } },
  { id: 'platform', label: { zh: '平台化集中与工程', en: 'Platform & Engineering' } },
];

export const docCatalog: readonly DocNavItem[] = [
  {
    slug: 'quick-start',
    group: 'start',
    title: { zh: '从零安装与代码示例', en: 'Quick Start & Examples' },
    summary: {
      zh: '发给 Agent 自动装或 1 行 npx 开箱（本机与 SSH 开发机自动适配）、样板间与可运行 SDK 示例。',
      en: 'Paste-to-Agent or one-command npx setup (auto-adapts to local & SSH devboxes), browser showcase, and SDK scripts.',
    },
    githubPath: { zh: 'examples/README.zh-CN.md', en: 'examples/README.md' },
  },
  {
    slug: 'zero-intrusion',
    group: 'start',
    title: {
      zh: '零入侵理念与控制面协作原理',
      en: 'Zero-Intrusion Philosophy & Mechanics',
    },
    summary: {
      zh: '为什么 AI Pier 拒绝向会话偷偷塞入 Prompt，以及如何基于事件状态机、合并窗口与按需拉取实现自动回调与多 Agent 协作。',
      en: 'Why AI Pier refuses hidden prompt injection, and how event-driven state machines, batch windows & pull-first memory power callbacks and collaboration.',
    },
    githubPath: { zh: 'docs/zero-intrusion.md', en: 'docs/zero-intrusion.en.md' },
  },
  {
    slug: 'workspace',
    group: 'start',
    title: {
      zh: '工作台、工具菜单、通道与单会话分享',
      en: 'Workspace, Tools Menu, Gateways & Sharing',
    },
    summary: {
      zh: '极简左栏、「工具 ⌄」平衡分栏、向上滚动无感加载历史、按协议默认网关与跨设备 @session 提及。',
      en: 'Minimalist rail, collapsible Tools workbench, zero-jump history loading, per-wireApi default gateways & @session handoff.',
    },
    githubPath: { zh: 'docs/workspace.md', en: 'docs/workspace.en.md' },
  },
  {
    slug: 'plugins',
    group: 'customize',
    title: {
      zh: 'PierPlugin v1 全栈插件、10 大官方插件与可选 Pier World',
      en: 'PierPlugin v1, 10 Official Plugins & Optional Pier World',
    },
    summary: {
      zh: '一行装齐 matters/terminal/preview/files/git/screen/cron/usage/notify/sync，支持 2 步写纯前端插件、可选开启 Pier World 2.5D 工作台与故障隔离。',
      en: 'Install 10 cross-device plugins in one command, build pure-frontend plugins in 2 steps, or toggle the optional 2.5D Pier World workbench with startup fault isolation.',
    },
    githubPath: { zh: 'docs/plugins.md', en: 'docs/plugins.en.md' },
  },
  {
    slug: 'matters',
    group: 'start',
    title: {
      zh: '事项、共享记忆与主控最佳实践',
      en: 'Matters, Memory & Coordinator Playbook',
    },
    summary: {
      zh: '从普通会话原地升级成事项/主控（pier matter start）、长期隔离共享记忆、同事项多主控并挂与一键主控交接。',
      en: 'Promote any thread in place (pier matter start), long-lived isolated shared memory, multiple coordinators per Matter & one-click handover.',
    },
    githubPath: { zh: 'docs/matters.md', en: 'docs/matters.en.md' },
  },
  {
    slug: 'multi-device',
    group: 'multidevice',
    title: {
      zh: '多设备集中聚合、配对与子路径反代',
      en: 'Multi-Device Hub, Pairing & Subpath Proxy',
    },
    summary: {
      zh: '把 Mac 与 Linux 开发机通过证书指纹固定 WSS 汇总到同一中心，支持 pier expose lan 局域网/自托管一键 HTTPS 配对、短配对码入网与同域子路径反代。',
      en: 'Pair Macs & Linux devboxes over pinned WSS via pier expose lan one-command HTTPS pairing, short pair codes & subpath reverse proxies.',
    },
    githubPath: { zh: 'docs/multi-device.md', en: 'docs/multi-device.en.md' },
  },
  {
    slug: 'zero-server-tailscale',
    group: 'multidevice',
    title: {
      zh: '零服务器多机方案（Tailscale Serve）',
      en: 'Zero-Server Personal Hub (Tailscale)',
    },
    summary: {
      zh: '无需云服务器、公网域名或反代，一条 pier expose tailscale 即可让电脑与手机随时 HTTPS 访问。',
      en: 'Expose a private trusted HTTPS hub with one command — no cloud server or reverse proxy.',
    },
    githubPath: { zh: 'docs/zero-server-tailscale.md', en: 'docs/zero-server-tailscale.en.md' },
  },
  {
    slug: 'api',
    group: 'customize',
    title: {
      zh: 'CLI、MCP（16 核心 + 插件扩展）与 HTTP/SSE 参考',
      en: 'CLI, MCP (16 Core + Plugins) & HTTP/SSE API',
    },
    summary: {
      zh: '完整 CLI、Agent Skill、16 核心与插件 MCP 工具、默认模型通道、只读 Fork 权限锁、隐藏会话与 /api/plugins/diagnostics。',
      en: 'Complete CLI, Agent Skill, 16 core + plugin MCP tools, default gateways, read-only fork locks, hidden sessions & /api/plugins/diagnostics.',
    },
    githubPath: { zh: 'docs/api.md', en: 'docs/api.en.md' },
  },
  {
    slug: 'architecture',
    group: 'customize',
    title: { zh: '架构设计、SDK 与 React/Vue 嵌入', en: 'Architecture, SDK & UI Embedding' },
    summary: {
      zh: '原生归属边界、同 turnId 多回复时间线，以及 React 19 / Vue 3 嵌入式 PierSessionEmbed（onOpenFile / steer-queue / PierQuestionCard）。',
      en: 'Origin ownership, multi-answer timelines, and React 19 / Vue 3 PierSessionEmbed (onOpenFile, steer/queue & PierQuestionCard).',
    },
    githubPath: { zh: 'docs/integration.md', en: 'docs/architecture.md' },
  },
  {
    slug: 'runtime-extensions',
    group: 'customize',
    title: { zh: '运行时扩展（RuntimeExtension v1）', en: 'Runtime Extensions (Protocol v1)' },
    summary: {
      zh: '接入 Codex（含 read-only）、Claude Code、Agy（含 ACP session/fork）与 4 运行时统一时间线，或编写独立 ESM 适配器。',
      en: 'Connect Codex (with read-only), Claude Code, Agy (with ACP session/fork) & unified 4-runtime timelines, or write a custom ESM adapter.',
    },
    githubPath: { zh: 'docs/runtime-extensions.md', en: 'docs/runtime-extensions.en.md' },
  },
  {
    slug: 'extensions',
    group: 'customize',
    title: {
      zh: '模型通道、默认网关与 CLI 扩展指南',
      en: 'Provider Gateways, Defaults & CLI Extensions',
    },
    summary: {
      zh: '按 wireApi 设为默认网关、额度耗尽/限流一键带上下文换通道续聊、双协议快捷配置与 CliExtension v1。',
      en: 'Per-wireApi default gateways, 1-click context-preserving provider switch on quota/rate limits, dual-protocol presets & CliExtension v1.',
    },
    githubPath: { zh: 'docs/extensions.md', en: 'docs/extensions.en.md' },
  },
  {
    slug: 'hub-platform',
    group: 'platform',
    title: {
      zh: '团队与企业平台化集中接入（@ai-pier/hub）',
      en: 'Platform & Enterprise Hub (@ai-pier/hub)',
    },
    summary: {
      zh: '嵌入式 Node 24 Hub、零代码 Webhook Hub、fork-readonly 权限上限锁、隐藏会话与同域子路径反代适配。',
      en: 'Embed createPierHub or deploy Webhook Hub with fork-readonly permission locks, hidden sessions & subpath reverse proxy support.',
    },
    githubPath: { zh: 'packages/hub/README.md', en: 'packages/hub/README.md' },
  },
  {
    slug: 'development',
    group: 'platform',
    title: { zh: '源码开发、测试与离线打包', en: 'Development, Testing & Distribution' },
    summary: {
      zh: '本地源码构建、Playwright 端到端测试、双仓联调与跨平台离线安装包构建。',
      en: 'Local source builds, Playwright E2E verification, and portable tarball packaging.',
    },
    githubPath: { zh: 'docs/development.md', en: 'docs/development.en.md' },
  },
  {
    slug: 'changelog',
    group: 'start',
    title: { zh: '更新日志（Changelog）', en: 'Changelog' },
    summary: {
      zh: '按版本分类记录 AI Pier 开源底座的新增能力、体验优化与问题修复，与仓库 CHANGELOG.md 同源。',
      en: 'Versioned release notes (Added / Changed / Fixed) for open-source AI Pier, single-sourced from CHANGELOG.md.',
    },
    githubPath: { zh: 'CHANGELOG.zh-CN.md', en: 'CHANGELOG.md' },
  },
];

export const docBySlug = new Map<DocSlug, DocNavItem>(docCatalog.map((item) => [item.slug, item]));

/** Canonical slug aliases that preserve explicit overlay overrides while supporting stable doc links. */
export const docSlugAliases: Readonly<Record<string, DocSlug>> = {
  integration: 'architecture',
};

export function resolveDocSlugAlias(
  slug: DocSlug,
  knownDocs: ReadonlyMap<DocSlug, DocNavItem> = docBySlug,
): DocSlug {
  const normalized = slug.toLowerCase();
  if (knownDocs.has(normalized)) return normalized;
  const alias = docSlugAliases[normalized];
  if (alias && knownDocs.has(alias)) return alias;
  return normalized;
}

/** Map repository markdown filenames to internal docs portal slugs. */
export const mdFilenameToSlug: Record<string, DocSlug> = {
  'zero-intrusion.md': 'zero-intrusion',
  'zero-intrusion.en.md': 'zero-intrusion',
  'workspace.md': 'workspace',
  'workspace.en.md': 'workspace',
  'plugins.md': 'plugins',
  'plugins.en.md': 'plugins',
  'matters.md': 'matters',
  'matters.en.md': 'matters',
  'multi-device.md': 'multi-device',
  'multi-device.en.md': 'multi-device',
  'zero-server-tailscale.md': 'zero-server-tailscale',
  'zero-server-tailscale.en.md': 'zero-server-tailscale',
  'api.md': 'api',
  'api.en.md': 'api',
  'architecture.md': 'architecture',
  'integration.md': 'architecture',
  'runtime-extensions.md': 'runtime-extensions',
  'runtime-extensions.en.md': 'runtime-extensions',
  'extensions.md': 'extensions',
  'extensions.en.md': 'extensions',
  'development.md': 'development',
  'development.en.md': 'development',
  'CHANGELOG.md': 'changelog',
  'CHANGELOG.zh-CN.md': 'changelog',
};

export function mergeDocCatalog(overlay?: DocsOverlayManifest | null): readonly DocNavItem[] {
  const extraDocs = overlay?.extraDocs ?? [];
  const hiddenSet = new Set(overlay?.hiddenDocSlugs ?? []);
  if (!extraDocs.length && hiddenSet.size === 0) return docCatalog;
  const visibleBuiltins =
    hiddenSet.size > 0 ? docCatalog.filter((doc) => !hiddenSet.has(doc.slug)) : docCatalog;
  const visibleExtraDocs =
    hiddenSet.size > 0 ? extraDocs.filter((doc) => !hiddenSet.has(doc.slug)) : extraDocs;
  if (!visibleExtraDocs.length) return visibleBuiltins;

  const extraGroups = overlay?.extraGroups ?? [];
  const startGroupOrder = extraGroups
    .filter((group) => (group.position ?? 'start') !== 'end')
    .map((group) => group.id);
  const endGroupOrder = extraGroups
    .filter((group) => group.position === 'end')
    .map((group) => group.id);
  const startGroupSet = new Set(startGroupOrder);
  const endGroupSet = new Set(endGroupOrder);

  const startDocs = startGroupOrder.flatMap((groupId) =>
    visibleExtraDocs.filter((doc) => doc.group === groupId),
  );
  const builtinGroupExtraDocs = visibleExtraDocs.filter(
    (doc) => !startGroupSet.has(doc.group) && !endGroupSet.has(doc.group),
  );
  const endDocs = endGroupOrder.flatMap((groupId) =>
    visibleExtraDocs.filter((doc) => doc.group === groupId),
  );
  return [...startDocs, ...visibleBuiltins, ...builtinGroupExtraDocs, ...endDocs];
}

export function mergeDocGroups(overlay?: DocsOverlayManifest | null): readonly DocGroup[] {
  const extraGroups = overlay?.extraGroups ?? [];
  const hiddenCount = overlay?.hiddenDocSlugs?.length ?? 0;
  if (!extraGroups.length && hiddenCount === 0) return docGroups;
  const startGroups = extraGroups.filter((group) => (group.position ?? 'start') !== 'end');
  const endGroups = extraGroups.filter((group) => group.position === 'end');
  const combined = [...startGroups, ...docGroups, ...endGroups];
  if (hiddenCount === 0) return combined;
  const visibleGroupIds = new Set(mergeDocCatalog(overlay).map((doc) => doc.group));
  return combined.filter((group) => visibleGroupIds.has(group.id));
}

export function mergeQuickStartTabs(
  overlay?: DocsOverlayManifest | null,
): readonly QuickStartTab[] {
  const extraTabs = overlay?.extraQuickStartTabs ?? [];
  const startTabs = extraTabs.filter((tab) => (tab.position ?? 'start') !== 'end');
  const endTabs = extraTabs.filter((tab) => tab.position === 'end');
  if (overlay?.replaceQuickStartTabs === true && extraTabs.length > 0) {
    return [...startTabs, ...endTabs];
  }
  const hiddenIds = new Set(overlay?.hiddenQuickStartTabIds ?? []);
  const visibleBuiltins = hiddenIds.size
    ? quickStartTabs.filter((tab) => !hiddenIds.has(tab.id))
    : quickStartTabs;
  const merged = [...startTabs, ...visibleBuiltins, ...endTabs];
  return merged.length > 0 ? merged : quickStartTabs;
}
