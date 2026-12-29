import type { UiLocale } from '../i18n.tsx';
import type { TopologyHop, TopologyNode } from './arch-types.ts';
import type { JourneyCard, ShowcaseFeature } from './catalog-landing.ts';
import type { DocSlug } from './catalog.ts';
import type { DocsOverlayManifest } from './docs-overlay-sanitize.ts';

export interface OverlayJourneyCardPatch {
  tag?: Record<UiLocale, string>;
  title?: Record<UiLocale, string>;
  desc?: Record<UiLocale, string>;
  bullets?: Record<UiLocale, string[]>;
  slug?: DocSlug;
}

export interface OverlayShowcaseFeaturePatch {
  tag?: Record<UiLocale, string>;
  title?: Record<UiLocale, string>;
  desc?: Record<UiLocale, string>;
  primaryCta?: { label: Record<UiLocale, string>; slug: DocSlug };
}

export interface OverlayTopologyNodePatch {
  subtitle?: Record<UiLocale, string>;
  protocolTags?: string[];
  highlights?: Record<UiLocale, string[]>;
  docSlug?: DocSlug;
  docLabel?: Record<UiLocale, string>;
}

export interface OverlayTopologyHopPatch {
  edgeNote?: Record<UiLocale, string>;
}

export interface OverlayLandingOverrides {
  quickStartSubtitle?: Record<UiLocale, string>;
  journeySubtitle?: Record<UiLocale, string>;
  journeyCards?: Record<string, OverlayJourneyCardPatch>;
  showcaseFeatures?: Record<string, OverlayShowcaseFeaturePatch>;
  topologyNodes?: Record<string, OverlayTopologyNodePatch>;
  topologyFlowHops?: Record<string, OverlayTopologyHopPatch>;
}

const SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const PATCH_KEY_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function readLocalizedText(value: unknown): Record<UiLocale, string> | undefined {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed ? { zh: trimmed, en: trimmed } : undefined;
  }
  if (!isRecord(value)) return undefined;
  const rawZh = typeof value.zh === 'string' ? value.zh.trim() : undefined;
  const rawEn = typeof value.en === 'string' ? value.en.trim() : undefined;
  const zh = rawZh || rawEn;
  const en = rawEn || rawZh;
  if (!zh || !en) return undefined;
  return { zh, en };
}

function readStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string') return undefined;
    const trimmed = item.trim();
    if (!trimmed) return undefined;
    out.push(trimmed);
  }
  return out.length > 0 ? out : undefined;
}

function readLocalizedStringArray(value: unknown): Record<UiLocale, string[]> | undefined {
  if (Array.isArray(value)) {
    const items = readStringArray(value);
    return items ? { zh: items, en: items } : undefined;
  }
  if (!isRecord(value)) return undefined;
  const rawZh = value.zh !== undefined ? readStringArray(value.zh) : undefined;
  const rawEn = value.en !== undefined ? readStringArray(value.en) : undefined;
  const zh = rawZh ?? rawEn;
  const en = rawEn ?? rawZh;
  if (!zh || !en) return undefined;
  return { zh, en };
}

function readValidSlug(value: unknown): DocSlug | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return SLUG_PATTERN.test(trimmed) ? trimmed : undefined;
}

export function sanitizeHiddenDocSlugs(input: unknown): string[] | undefined {
  if (!Array.isArray(input)) return undefined;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of input) {
    const slug = readValidSlug(raw);
    if (!slug || seen.has(slug)) continue;
    seen.add(slug);
    out.push(slug);
  }
  return out.length > 0 ? out : undefined;
}

function sanitizePatchRecord<T>(
  input: unknown,
  parseItem: (raw: Record<string, unknown>) => T | undefined,
): Record<string, T> | undefined {
  if (!isRecord(input)) return undefined;
  const out: Record<string, T> = {};
  for (const [key, rawValue] of Object.entries(input)) {
    if (!PATCH_KEY_PATTERN.test(key) || !isRecord(rawValue)) continue;
    const parsed = parseItem(rawValue);
    if (parsed !== undefined) out[key] = parsed;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function sanitizeLandingOverrides(input: unknown): OverlayLandingOverrides | undefined {
  if (!isRecord(input)) return undefined;
  const out: OverlayLandingOverrides = {};

  const quickStartSubtitle = readLocalizedText(input.quickStartSubtitle);
  if (quickStartSubtitle) out.quickStartSubtitle = quickStartSubtitle;

  const journeySubtitle = readLocalizedText(input.journeySubtitle);
  if (journeySubtitle) out.journeySubtitle = journeySubtitle;

  const journeyCards = sanitizePatchRecord<OverlayJourneyCardPatch>(input.journeyCards, (raw) => {
    const patch: OverlayJourneyCardPatch = {};
    const tag = readLocalizedText(raw.tag);
    const title = readLocalizedText(raw.title);
    const desc = readLocalizedText(raw.desc);
    const bullets = readLocalizedStringArray(raw.bullets);
    const slug = readValidSlug(raw.slug);
    if (tag) patch.tag = tag;
    if (title) patch.title = title;
    if (desc) patch.desc = desc;
    if (bullets) patch.bullets = bullets;
    if (slug) patch.slug = slug;
    return Object.keys(patch).length > 0 ? patch : undefined;
  });
  if (journeyCards) out.journeyCards = journeyCards;

  const showcaseFeatures = sanitizePatchRecord<OverlayShowcaseFeaturePatch>(
    input.showcaseFeatures,
    (raw) => {
      const patch: OverlayShowcaseFeaturePatch = {};
      const tag = readLocalizedText(raw.tag);
      const title = readLocalizedText(raw.title);
      const desc = readLocalizedText(raw.desc);
      if (tag) patch.tag = tag;
      if (title) patch.title = title;
      if (desc) patch.desc = desc;
      if (isRecord(raw.primaryCta)) {
        const label = readLocalizedText(raw.primaryCta.label);
        const slug = readValidSlug(raw.primaryCta.slug);
        if (label && slug) patch.primaryCta = { label, slug };
      }
      return Object.keys(patch).length > 0 ? patch : undefined;
    },
  );
  if (showcaseFeatures) out.showcaseFeatures = showcaseFeatures;

  const topologyNodes = sanitizePatchRecord<OverlayTopologyNodePatch>(
    input.topologyNodes,
    (raw) => {
      const patch: OverlayTopologyNodePatch = {};
      const subtitle = readLocalizedText(raw.subtitle);
      const protocolTags = readStringArray(raw.protocolTags);
      const highlights = readLocalizedStringArray(raw.highlights);
      const docSlug = readValidSlug(raw.docSlug);
      const docLabel = readLocalizedText(raw.docLabel);
      if (subtitle) patch.subtitle = subtitle;
      if (protocolTags) patch.protocolTags = protocolTags;
      if (highlights) patch.highlights = highlights;
      if (docSlug) patch.docSlug = docSlug;
      if (docLabel) patch.docLabel = docLabel;
      return Object.keys(patch).length > 0 ? patch : undefined;
    },
  );
  if (topologyNodes) out.topologyNodes = topologyNodes;

  const topologyFlowHops = sanitizePatchRecord<OverlayTopologyHopPatch>(
    input.topologyFlowHops,
    (raw) => {
      const edgeNote = readLocalizedText(raw.edgeNote);
      return edgeNote ? { edgeNote } : undefined;
    },
  );
  if (topologyFlowHops) out.topologyFlowHops = topologyFlowHops;

  return Object.keys(out).length > 0 ? out : undefined;
}

export function mergeJourneyCards(
  cards: readonly JourneyCard[],
  overlay?: DocsOverlayManifest | null,
): readonly JourneyCard[] {
  const patches = overlay?.landingOverrides?.journeyCards;
  if (!patches) return cards;
  return cards.map((card) => {
    const key = card.id ?? card.slug;
    const patch = patches[key];
    if (!patch) return card;
    return {
      ...card,
      ...(patch.tag ? { tag: patch.tag } : {}),
      ...(patch.title ? { title: patch.title } : {}),
      ...(patch.desc ? { desc: patch.desc } : {}),
      ...(patch.bullets ? { bullets: patch.bullets } : {}),
      ...(patch.slug ? { slug: patch.slug } : {}),
    };
  });
}

export function mergeShowcaseFeatures(
  features: readonly ShowcaseFeature[],
  overlay?: DocsOverlayManifest | null,
): readonly ShowcaseFeature[] {
  const patches = overlay?.landingOverrides?.showcaseFeatures;
  if (!patches) return features;
  return features.map((feature) => {
    const patch = patches[feature.id];
    if (!patch) return feature;
    return {
      ...feature,
      ...(patch.tag ? { tag: patch.tag } : {}),
      ...(patch.title ? { title: patch.title } : {}),
      ...(patch.desc ? { desc: patch.desc } : {}),
      ...(patch.primaryCta ? { primaryCta: patch.primaryCta } : {}),
    };
  });
}

export function mergeTopologyNodes(
  nodes: readonly TopologyNode[],
  overlay?: DocsOverlayManifest | null,
): readonly TopologyNode[] {
  const patches = overlay?.landingOverrides?.topologyNodes;
  if (!patches) return nodes;
  return nodes.map((node) => {
    const patch = patches[node.id];
    if (!patch) return node;
    return {
      ...node,
      ...(patch.subtitle ? { subtitle: patch.subtitle } : {}),
      ...(patch.protocolTags ? { protocolTags: patch.protocolTags } : {}),
      ...(patch.highlights ? { highlights: patch.highlights } : {}),
      ...(patch.docSlug ? { docSlug: patch.docSlug } : {}),
      ...(patch.docLabel ? { docLabel: patch.docLabel } : {}),
    };
  });
}

export function mergeTopologyFlowHops(
  hops: readonly TopologyHop[],
  overlay?: DocsOverlayManifest | null,
): readonly TopologyHop[] {
  const patches = overlay?.landingOverrides?.topologyFlowHops;
  if (!patches) return hops;
  return hops.map((hop) => {
    const patch = patches[hop.id];
    if (!patch) return hop;
    return {
      ...hop,
      ...(patch.edgeNote ? { edgeNote: patch.edgeNote } : {}),
    };
  });
}
