import type { UiLocale } from '../i18n.tsx';
import type { DocGroup, DocGroupId, DocSlug, QuickStartTab } from './catalog.ts';

export type OverlayPosition = 'start' | 'end';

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

export interface OverlayQuickStartTab extends QuickStartTab {
  position?: OverlayPosition;
}

export type TrustCardId = 'native_switch' | 'zero_hijack' | 'clean_exit';

export interface OverlayLiveWorkbenchRule {
  id: string;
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

export interface DocsOverlayManifest {
  siteBadge?: Record<UiLocale, string>;
  extraGroups?: OverlayDocGroup[];
  extraDocs?: OverlayDocItem[];
  extraQuickStartTabs?: OverlayQuickStartTab[];
  hiddenQuickStartTabIds?: string[];
  replaceQuickStartTabs?: boolean;
  liveWorkbenchOverlay?: OverlayLiveWorkbenchConfig;
  trustCardNotes?: Partial<Record<TrustCardId, Record<UiLocale, string>>>;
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

function isHttpUrl(value: unknown): value is string {
  return typeof value === 'string' && /^https?:\/\//i.test(value.trim());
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
  const siteBadge = readLocalizedText(input.siteBadge);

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
      extraQuickStartTabs.push({
        id: item.id.trim(),
        label,
        code,
        ...(note ? { note } : {}),
        ...(kind ? { kind } : {}),
        ...(docSlug ? { docSlug } : {}),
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
  const liveWorkbenchOverlay = sanitizeLiveWorkbenchOverlay(input.liveWorkbenchOverlay);
  const trustCardNotes = sanitizeTrustCardNotes(input.trustCardNotes);

  return {
    ...(siteBadge ? { siteBadge } : {}),
    extraGroups,
    extraDocs,
    extraQuickStartTabs,
    ...(hiddenQuickStartTabIds.length ? { hiddenQuickStartTabIds } : {}),
    ...(replaceQuickStartTabs ? { replaceQuickStartTabs: true } : {}),
    ...(liveWorkbenchOverlay ? { liveWorkbenchOverlay } : {}),
    ...(trustCardNotes ? { trustCardNotes } : {}),
  };
}
