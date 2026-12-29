import type { UiLocale } from '../i18n.tsx';
import type { DocGroup, DocGroupId, DocSlug, QuickStartTab } from './catalog.ts';
import {
  BUILTIN_DOC_SLUG_SET,
  sanitizeDocsVersion,
  sanitizeHiddenDocSlugs,
  sanitizeLandingOverrides,
  type OverlayLandingOverrides,
} from './docs-overlay-landing.ts';
export {
  mergeJourneyCards,
  mergeShowcaseFeatures,
  mergeTopologyFlowHops,
  mergeTopologyNodes,
  sanitizeHiddenDocSlugs,
  sanitizeLandingOverrides,
  type OverlayJourneyCardPatch,
  type OverlayLandingOverrides,
  type OverlayShowcaseFeaturePatch,
  type OverlayTopologyHopPatch,
  type OverlayTopologyNodePatch,
} from './docs-overlay-landing.ts';

export type OverlayPosition = 'start' | 'end';
export type OverlayMatterScope = 'matter_a' | 'matter_b';

export interface OverlayDocGroup extends DocGroup {
  position?: OverlayPosition;
}

export interface OverlayDocItem {
  slug: DocSlug;
  group: DocGroupId;
  title: Record<UiLocale, string>;
  summary: Record<UiLocale, string>;
  sourceUrl?: Record<UiLocale, string>;
}

export interface OverlayExternalLink {
  label: Record<UiLocale, string>;
  url: Record<UiLocale, string>;
}

export interface OverlayQuickStartTab extends QuickStartTab {
  position?: OverlayPosition;
}

export type TrustCardId = 'native_switch' | 'zero_hijack' | 'clean_exit';

export interface OverlayLiveWorkbenchRule {
  id: string;
  targetMatterId?: OverlayMatterScope;
  chipLabel: Record<UiLocale, string>;
  chipHint?: Record<UiLocale, string>;
  userPrompt: Record<UiLocale, string>;
  coordinatorAck: Record<UiLocale, string>;
  memoryTitle: Record<UiLocale, string>;
  memoryDetail: Record<UiLocale, string>;
  round2Prompt: Record<UiLocale, string>;
  round2InboundBubble: Record<UiLocale, string>;
  round2InboundMeta: Record<UiLocale, string>;
  round2AckAttached: Record<UiLocale, string>;
  round2AckRevoked: Record<UiLocale, string>;
  round2ChildNodeTitle: Record<UiLocale, string>;
  round2ChildNodeDoneBadge: Record<UiLocale, string>;
  round2CoordinatorSummary: Record<UiLocale, string>;
  round2VerifyBanner: Record<UiLocale, string>;
}

export interface OverlayLiveWorkbenchConfig {
  extraRules: readonly OverlayLiveWorkbenchRule[];
}

export interface OverlayDemoChannelTodo {
  id: string;
  title: Record<UiLocale, string>;
  source: Record<UiLocale, string>;
  statusBadge: Record<UiLocale, string>;
  statusTone?: 'warn' | 'good' | 'info';
  detail: Record<UiLocale, string>;
  actionLabel?: Record<UiLocale, string>;
  targetSessionId?: string;
}

export interface OverlayDemoChannelRule {
  id: string;
  title: Record<UiLocale, string>;
  modeBadge: Record<UiLocale, string>;
  summary: Record<UiLocale, string>;
  triggerLabel: Record<UiLocale, string>;
  targetSessionId?: string;
  targetMatterId?: OverlayMatterScope;
  simulatedEvent: {
    title: Record<UiLocale, string>;
    detail: Record<UiLocale, string>;
    statusBadge: Record<UiLocale, string>;
    resolvedBadge: Record<UiLocale, string>;
    coordinatorContext: Record<UiLocale, string>;
    jumpLabel?: Record<UiLocale, string>;
  };
}

export interface OverlayDemoChannelActivity {
  id: string;
  time: Record<UiLocale, string>;
  title: Record<UiLocale, string>;
  detail: Record<UiLocale, string>;
  badge?: Record<UiLocale, string>;
}

export interface OverlayDemoChannelTab {
  id: string;
  tabLabel: Record<UiLocale, string>;
  pageTitle: Record<UiLocale, string>;
  pageSubtitle: Record<UiLocale, string>;
  safetyBanner?: Record<UiLocale, string>;
  subTabLabels: {
    todos: Record<UiLocale, string>;
    rules: Record<UiLocale, string>;
    activity: Record<UiLocale, string>;
  };
  todos: readonly OverlayDemoChannelTodo[];
  rules: readonly OverlayDemoChannelRule[];
  activities: readonly OverlayDemoChannelActivity[];
}

export interface DocsOverlayManifest {
  docsVersion?: string;
  siteBadge?: Record<UiLocale, string>;
  imagesBaseUrl?: string;
  headerLinks?: OverlayExternalLink[];
  extraGroups?: OverlayDocGroup[];
  extraDocs?: OverlayDocItem[];
  hiddenDocSlugs?: string[];
  extraQuickStartTabs?: OverlayQuickStartTab[];
  hiddenQuickStartTabIds?: string[];
  replaceQuickStartTabs?: boolean;
  liveWorkbenchOverlay?: OverlayLiveWorkbenchConfig;
  demoChannelTab?: OverlayDemoChannelTab;
  trustCardNotes?: Partial<Record<TrustCardId, Record<UiLocale, string>>>;
  landingOverrides?: OverlayLandingOverrides;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function readLocalizedText(
  value: unknown,
  allowEmpty = false,
): Record<UiLocale, string> | undefined {
  if (typeof value === 'string') {
    if (!allowEmpty && !value.trim()) return undefined;
    return { zh: value, en: value };
  }
  if (!isRecord(value)) return undefined;
  const rawZh = typeof value.zh === 'string' ? value.zh : undefined;
  const rawEn = typeof value.en === 'string' ? value.en : undefined;
  const zh = rawZh && rawZh.trim() ? rawZh : rawEn;
  const en = rawEn && rawEn.trim() ? rawEn : rawZh;
  if (!allowEmpty && (!zh?.trim() || !en?.trim())) return undefined;
  return { zh: zh ?? '', en: en ?? '' };
}

const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/;

export function sanitizeImagesBaseUrl(value: unknown): string | undefined {
  if (typeof value !== 'string' || CONTROL_CHAR_PATTERN.test(value)) return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.includes('?') || trimmed.includes('#') || trimmed.includes('\\')) {
    return undefined;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined;
  if (parsed.username !== '' || parsed.password !== '') return undefined;
  if (parsed.search !== '' || parsed.hash !== '') return undefined;
  return parsed.href.replace(/\/+$/, '');
}

export function resolveDocImageUrl(
  fileName: string,
  base: string,
  overlay?: Pick<DocsOverlayManifest, 'imagesBaseUrl'> | null,
): string {
  if (typeof fileName !== 'string' || CONTROL_CHAR_PATTERN.test(fileName)) return '';
  const trimmed = fileName.trim();
  if (!trimmed) return '';
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed) || trimmed.startsWith('//')) return '';

  const normalizedSlashes = trimmed.replace(/\\/g, '/');
  let rel = normalizedSlashes.replace(/^(?:\.\/)+/, '').replace(/^\/+/, '');
  rel = rel.replace(/^(?:\.\.\/)*(?:docs\/)?images\//i, '');

  const segments: string[] = [];
  for (const seg of rel.split('/')) {
    if (!seg || seg === '.') continue;
    let decoded: string;
    try {
      decoded = decodeURIComponent(seg);
    } catch {
      return '';
    }
    if (
      seg === '..' ||
      decoded === '..' ||
      decoded.includes('/') ||
      decoded.includes('\\') ||
      CONTROL_CHAR_PATTERN.test(decoded)
    ) {
      return '';
    }
    segments.push(seg);
  }
  if (segments.length === 0) return '';

  const normalizedPath = segments.join('/');
  const imagesBaseUrl = sanitizeImagesBaseUrl(overlay?.imagesBaseUrl);
  if (imagesBaseUrl) {
    return `${imagesBaseUrl}/${normalizedPath}`;
  }
  return `${base}images/${normalizedPath}`;
}

function isHttpUrl(value: unknown): value is string {
  if (typeof value !== 'string' || CONTROL_CHAR_PATTERN.test(value)) return false;
  const trimmed = value.trim();
  if (!/^https?:\/\//i.test(trimmed)) return false;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function sanitizeExternalLink(value: unknown): OverlayExternalLink | undefined {
  if (!isRecord(value)) return undefined;
  const label = readLocalizedText(value.label);
  const url = readLocalizedUrl(value.url);
  if (!label || !url) return undefined;
  return { label, url };
}

const MAX_HEADER_LINKS = 2;

function sanitizeHeaderLinks(input: unknown): OverlayExternalLink[] | undefined {
  if (!Array.isArray(input)) return undefined;
  const links: OverlayExternalLink[] = [];
  for (const item of input) {
    if (links.length >= MAX_HEADER_LINKS) break;
    const link = sanitizeExternalLink(item);
    if (link) links.push(link);
  }
  return links.length > 0 ? links : undefined;
}

function readLocalizedUrl(value: unknown): Record<UiLocale, string> | undefined {
  if (isHttpUrl(value)) {
    const trimmed = value.trim();
    return { zh: trimmed, en: trimmed };
  }
  if (!isRecord(value)) return undefined;
  const zh = isHttpUrl(value.zh) ? value.zh.trim() : undefined;
  const en = isHttpUrl(value.en) ? value.en.trim() : undefined;
  if (!zh && !en) return undefined;
  return { zh: (zh ?? en)!, en: (en ?? zh)! };
}

function readPosition(value: unknown): OverlayPosition {
  return value === 'end' ? 'end' : 'start';
}

function readMatterScope(value: unknown): OverlayMatterScope | undefined {
  return value === 'matter_a' || value === 'matter_b' ? value : undefined;
}

const VALID_RULE_ID = /^[a-z0-9][a-z0-9_-]{1,48}$/;
const VALID_TRUST_CARD_IDS = new Set<TrustCardId>(['native_switch', 'zero_hijack', 'clean_exit']);

function sanitizeLiveWorkbenchOverlay(input: unknown): OverlayLiveWorkbenchConfig | undefined {
  if (!isRecord(input) || !Array.isArray(input.extraRules)) return undefined;
  const extraRules: OverlayLiveWorkbenchRule[] = [];
  const seen = new Set<string>();
  for (const rawRule of input.extraRules) {
    if (!isRecord(rawRule) || typeof rawRule.id !== 'string') continue;
    const id = rawRule.id.trim();
    if (!VALID_RULE_ID.test(id) || seen.has(id)) continue;
    const targetMatterId = readMatterScope(rawRule.targetMatterId);
    const chipLabel = readLocalizedText(rawRule.chipLabel);
    const chipHint = readLocalizedText(rawRule.chipHint);
    const userPrompt = readLocalizedText(rawRule.userPrompt);
    const coordinatorAck = readLocalizedText(rawRule.coordinatorAck);
    const memoryTitle = readLocalizedText(rawRule.memoryTitle);
    const memoryDetail = readLocalizedText(rawRule.memoryDetail);
    const round2Prompt = readLocalizedText(rawRule.round2Prompt);
    const round2InboundBubble = readLocalizedText(rawRule.round2InboundBubble);
    const round2InboundMeta = readLocalizedText(rawRule.round2InboundMeta);
    const round2AckAttached = readLocalizedText(rawRule.round2AckAttached);
    const round2AckRevoked = readLocalizedText(rawRule.round2AckRevoked);
    const round2ChildNodeTitle = readLocalizedText(rawRule.round2ChildNodeTitle);
    const round2ChildNodeDoneBadge = readLocalizedText(rawRule.round2ChildNodeDoneBadge);
    const round2CoordinatorSummary = readLocalizedText(rawRule.round2CoordinatorSummary);
    const round2VerifyBanner = readLocalizedText(rawRule.round2VerifyBanner);
    if (
      !chipLabel ||
      !userPrompt ||
      !coordinatorAck ||
      !memoryTitle ||
      !memoryDetail ||
      !round2Prompt ||
      !round2InboundBubble ||
      !round2InboundMeta ||
      !round2AckAttached ||
      !round2AckRevoked ||
      !round2ChildNodeTitle ||
      !round2ChildNodeDoneBadge ||
      !round2CoordinatorSummary ||
      !round2VerifyBanner
    ) {
      continue;
    }
    seen.add(id);
    extraRules.push({
      id,
      ...(targetMatterId ? { targetMatterId } : {}),
      chipLabel,
      ...(chipHint ? { chipHint } : {}),
      userPrompt,
      coordinatorAck,
      memoryTitle,
      memoryDetail,
      round2Prompt,
      round2InboundBubble,
      round2InboundMeta,
      round2AckAttached,
      round2AckRevoked,
      round2ChildNodeTitle,
      round2ChildNodeDoneBadge,
      round2CoordinatorSummary,
      round2VerifyBanner,
    });
  }
  return extraRules.length > 0 ? { extraRules } : undefined;
}

function sanitizeDemoChannelTab(input: unknown): OverlayDemoChannelTab | undefined {
  if (!isRecord(input) || typeof input.id !== 'string') return undefined;
  const id = input.id.trim();
  if (!VALID_RULE_ID.test(id)) return undefined;
  const tabLabel = readLocalizedText(input.tabLabel);
  const pageTitle = readLocalizedText(input.pageTitle);
  const pageSubtitle = readLocalizedText(input.pageSubtitle);
  const safetyBanner = readLocalizedText(input.safetyBanner);
  if (!tabLabel || !pageTitle || !pageSubtitle || !isRecord(input.subTabLabels)) return undefined;
  const todosLabel = readLocalizedText(input.subTabLabels.todos);
  const rulesLabel = readLocalizedText(input.subTabLabels.rules);
  const activityLabel = readLocalizedText(input.subTabLabels.activity);
  if (!todosLabel || !rulesLabel || !activityLabel) return undefined;

  const todos: OverlayDemoChannelTodo[] = [];
  if (Array.isArray(input.todos)) {
    for (const raw of input.todos) {
      if (!isRecord(raw) || typeof raw.id !== 'string' || !raw.id.trim()) continue;
      const title = readLocalizedText(raw.title);
      const source = readLocalizedText(raw.source);
      const statusBadge = readLocalizedText(raw.statusBadge);
      const detail = readLocalizedText(raw.detail);
      if (!title || !source || !statusBadge || !detail) continue;
      const actionLabel = readLocalizedText(raw.actionLabel);
      const statusTone =
        raw.statusTone === 'warn' || raw.statusTone === 'good' || raw.statusTone === 'info'
          ? raw.statusTone
          : undefined;
      const targetSessionId =
        typeof raw.targetSessionId === 'string' && raw.targetSessionId.trim()
          ? raw.targetSessionId.trim()
          : undefined;
      todos.push({
        id: raw.id.trim(),
        title,
        source,
        statusBadge,
        ...(statusTone ? { statusTone } : {}),
        detail,
        ...(actionLabel ? { actionLabel } : {}),
        ...(targetSessionId ? { targetSessionId } : {}),
      });
    }
  }

  const rules: OverlayDemoChannelRule[] = [];
  if (Array.isArray(input.rules)) {
    for (const raw of input.rules) {
      if (!isRecord(raw) || typeof raw.id !== 'string' || !raw.id.trim()) continue;
      const title = readLocalizedText(raw.title);
      const modeBadge = readLocalizedText(raw.modeBadge);
      const summary = readLocalizedText(raw.summary);
      const triggerLabel = readLocalizedText(raw.triggerLabel);
      if (!title || !modeBadge || !summary || !triggerLabel || !isRecord(raw.simulatedEvent)) {
        continue;
      }
      const evTitle = readLocalizedText(raw.simulatedEvent.title);
      const evDetail = readLocalizedText(raw.simulatedEvent.detail);
      const evStatus = readLocalizedText(raw.simulatedEvent.statusBadge);
      const evResolved = readLocalizedText(raw.simulatedEvent.resolvedBadge);
      const evContext = readLocalizedText(raw.simulatedEvent.coordinatorContext);
      const evJump = readLocalizedText(raw.simulatedEvent.jumpLabel);
      if (!evTitle || !evDetail || !evStatus || !evResolved || !evContext) continue;
      const targetSessionId =
        typeof raw.targetSessionId === 'string' && raw.targetSessionId.trim()
          ? raw.targetSessionId.trim()
          : undefined;
      const targetMatterId = readMatterScope(raw.targetMatterId);
      rules.push({
        id: raw.id.trim(),
        title,
        modeBadge,
        summary,
        triggerLabel,
        ...(targetSessionId ? { targetSessionId } : {}),
        ...(targetMatterId ? { targetMatterId } : {}),
        simulatedEvent: {
          title: evTitle,
          detail: evDetail,
          statusBadge: evStatus,
          resolvedBadge: evResolved,
          coordinatorContext: evContext,
          ...(evJump ? { jumpLabel: evJump } : {}),
        },
      });
    }
  }

  const activities: OverlayDemoChannelActivity[] = [];
  if (Array.isArray(input.activities)) {
    for (const raw of input.activities) {
      if (!isRecord(raw) || typeof raw.id !== 'string' || !raw.id.trim()) continue;
      const time = readLocalizedText(raw.time);
      const title = readLocalizedText(raw.title);
      const detail = readLocalizedText(raw.detail);
      if (!time || !title || !detail) continue;
      const badge = readLocalizedText(raw.badge);
      activities.push({
        id: raw.id.trim(),
        time,
        title,
        detail,
        ...(badge ? { badge } : {}),
      });
    }
  }

  if (rules.length === 0) return undefined;
  return {
    id,
    tabLabel,
    pageTitle,
    pageSubtitle,
    ...(safetyBanner ? { safetyBanner } : {}),
    subTabLabels: { todos: todosLabel, rules: rulesLabel, activity: activityLabel },
    todos,
    rules,
    activities,
  };
}

function sanitizeTrustCardNotes(
  input: unknown,
): Partial<Record<TrustCardId, Record<UiLocale, string>>> | undefined {
  if (!isRecord(input)) return undefined;
  const out: Partial<Record<TrustCardId, Record<UiLocale, string>>> = {};
  for (const [key, rawValue] of Object.entries(input)) {
    if (!VALID_TRUST_CARD_IDS.has(key as TrustCardId)) continue;
    const text = readLocalizedText(rawValue);
    if (text) out[key as TrustCardId] = text;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function sanitizeDocsOverlay(input: unknown): DocsOverlayManifest | null {
  if (!isRecord(input)) return null;
  const docsVersion = sanitizeDocsVersion(input.docsVersion);
  const siteBadge = readLocalizedText(input.siteBadge);
  const imagesBaseUrl = sanitizeImagesBaseUrl(input.imagesBaseUrl);

  const extraGroups: OverlayDocGroup[] = [];
  if (Array.isArray(input.extraGroups)) {
    for (const item of input.extraGroups) {
      if (!isRecord(item) || typeof item.id !== 'string' || !item.id.trim()) continue;
      const label = readLocalizedText(item.label);
      if (!label) continue;
      extraGroups.push({ id: item.id.trim(), label, position: readPosition(item.position) });
    }
  }

  const extraDocs: OverlayDocItem[] = [];
  if (Array.isArray(input.extraDocs)) {
    for (const item of input.extraDocs) {
      if (
        !isRecord(item) ||
        typeof item.slug !== 'string' ||
        !item.slug.trim() ||
        typeof item.group !== 'string' ||
        !item.group.trim()
      ) {
        continue;
      }
      const title = readLocalizedText(item.title);
      if (!title) continue;
      const summary = readLocalizedText(item.summary, true) ?? { zh: '', en: '' };
      const sourceUrl = readLocalizedUrl(item.sourceUrl);
      extraDocs.push({
        slug: item.slug.trim(),
        group: item.group.trim(),
        title,
        summary,
        ...(sourceUrl ? { sourceUrl } : {}),
      });
    }
  }

  const extraQuickStartTabs: OverlayQuickStartTab[] = [];
  if (Array.isArray(input.extraQuickStartTabs)) {
    for (const item of input.extraQuickStartTabs) {
      if (!isRecord(item) || typeof item.id !== 'string' || !item.id.trim()) continue;
      const label = readLocalizedText(item.label);
      const code = readLocalizedText(item.code);
      if (!label || !code) continue;
      const note = readLocalizedText(item.note, true);
      const kind = item.kind === 'prompt' || item.kind === 'command' ? item.kind : undefined;
      const docSlug =
        typeof item.docSlug === 'string' && item.docSlug.trim() ? item.docSlug.trim() : undefined;
      const externalLink = sanitizeExternalLink(item.externalLink);
      extraQuickStartTabs.push({
        id: item.id.trim(),
        label,
        code,
        ...(note ? { note } : {}),
        ...(kind ? { kind } : {}),
        ...(docSlug ? { docSlug } : {}),
        ...(externalLink ? { externalLink } : {}),
        position: readPosition(item.position),
      });
    }
  }

  const hiddenQuickStartTabIds: string[] = [];
  if (Array.isArray(input.hiddenQuickStartTabIds)) {
    const seenHidden = new Set<string>();
    for (const rawId of input.hiddenQuickStartTabIds) {
      if (typeof rawId !== 'string') continue;
      const trimmed = rawId.trim();
      if (!trimmed || seenHidden.has(trimmed)) continue;
      seenHidden.add(trimmed);
      hiddenQuickStartTabIds.push(trimmed);
    }
  }
  const replaceQuickStartTabs = input.replaceQuickStartTabs === true;
  const extraDocSlugSet = new Set(extraDocs.map((doc) => doc.slug));
  const hiddenDocSlugs = sanitizeHiddenDocSlugs(input.hiddenDocSlugs, extraDocSlugSet);
  const hiddenDocSlugSet = new Set(hiddenDocSlugs ?? []);
  const visibleDocSlugs = new Set<string>([
    ...[...BUILTIN_DOC_SLUG_SET].filter((slug) => !hiddenDocSlugSet.has(slug)),
    ...extraDocSlugSet,
  ]);
  const headerLinks = sanitizeHeaderLinks(input.headerLinks);
  const liveWorkbenchOverlay = sanitizeLiveWorkbenchOverlay(input.liveWorkbenchOverlay);
  const demoChannelTab = sanitizeDemoChannelTab(input.demoChannelTab);
  const trustCardNotes = sanitizeTrustCardNotes(input.trustCardNotes);
  const landingOverrides = sanitizeLandingOverrides(input.landingOverrides, visibleDocSlugs);

  return {
    ...(docsVersion ? { docsVersion } : {}),
    ...(siteBadge ? { siteBadge } : {}),
    ...(imagesBaseUrl ? { imagesBaseUrl } : {}),
    ...(headerLinks ? { headerLinks } : {}),
    extraGroups,
    extraDocs,
    ...(hiddenDocSlugs ? { hiddenDocSlugs } : {}),
    extraQuickStartTabs,
    ...(hiddenQuickStartTabIds.length ? { hiddenQuickStartTabIds } : {}),
    ...(replaceQuickStartTabs ? { replaceQuickStartTabs: true } : {}),
    ...(liveWorkbenchOverlay ? { liveWorkbenchOverlay } : {}),
    ...(demoChannelTab ? { demoChannelTab } : {}),
    ...(trustCardNotes ? { trustCardNotes } : {}),
    ...(landingOverrides ? { landingOverrides } : {}),
  };
}
