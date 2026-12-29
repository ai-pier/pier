import type { UiLocale } from '../i18n.tsx';
import { topologyFlowHops, topologyNodes } from './arch-data-topology.ts';
import type { TopologyHop, TopologyNode } from './arch-types.ts';
import {
  journeyCards,
  showcaseFeatures,
  type JourneyCard,
  type ShowcaseFeature,
} from './catalog-landing.ts';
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

export const BUILTIN_DOC_SLUG_SET: ReadonlySet<string> = new Set([
  'quick-start',
  'zero-intrusion',
  'workspace',
  'plugins',
  'matters',
  'multi-device',
  'zero-server-tailscale',
  'api',
  'architecture',
  'runtime-extensions',
  'extensions',
  'hub-platform',
  'development',
]);

const RESERVED_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const DOCS_VERSION_PATTERN = /^[a-z0-9_-]{4,64}$/i;

export function sanitizeDocsVersion(input: unknown): string | undefined {
  if (typeof input !== 'string') return undefined;
  const trimmed = input.trim();
  return DOCS_VERSION_PATTERN.test(trimmed) ? trimmed : undefined;
}

const BUILTIN_JOURNEY_CARD_IDS: ReadonlySet<string> = new Set(
  journeyCards.map((card) => card.id ?? card.slug),
);
const BUILTIN_SHOWCASE_FEATURE_IDS: ReadonlySet<string> = new Set(
  showcaseFeatures.map((feature) => feature.id),
);
const BUILTIN_TOPOLOGY_NODE_IDS: ReadonlySet<string> = new Set(
  topologyNodes.map((node) => node.id),
);
const BUILTIN_TOPOLOGY_HOP_IDS: ReadonlySet<string> = new Set(
  topologyFlowHops.map((hop) => hop.id),
);

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasReservedOwnKey(value: Record<string, unknown>): boolean {
  return Object.getOwnPropertyNames(value).some((key) => RESERVED_KEYS.has(key));
}

function readLocalizedText(value: unknown): Record<UiLocale, string> | undefined {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed ? { zh: trimmed, en: trimmed } : undefined;
  }
  if (!isRecord(value) || hasReservedOwnKey(value)) return undefined;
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
  if (!isRecord(value) || hasReservedOwnKey(value)) return undefined;
  const rawZh = value.zh !== undefined ? readStringArray(value.zh) : undefined;
  const rawEn = value.en !== undefined ? readStringArray(value.en) : undefined;
  const zh = rawZh ?? rawEn;
  const en = rawEn ?? rawZh;
  if (!zh || !en) return undefined;
  return { zh, en };
}

function readValidSlug(value: unknown, visibleDocSlugs?: ReadonlySet<string>): DocSlug | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!SLUG_PATTERN.test(trimmed)) return undefined;
  if (visibleDocSlugs && !visibleDocSlugs.has(trimmed)) return undefined;
  return trimmed;
}

export function sanitizeHiddenDocSlugs(
  input: unknown,
  extraDocSlugs?: ReadonlySet<string>,
): string[] | undefined {
  if (!Array.isArray(input)) return undefined;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of input) {
    const slug = readValidSlug(raw);
    if (!slug || seen.has(slug)) continue;
    if (!BUILTIN_DOC_SLUG_SET.has(slug) || extraDocSlugs?.has(slug)) continue;
    seen.add(slug);
    out.push(slug);
  }
  const visibleCount = BUILTIN_DOC_SLUG_SET.size - seen.size + (extraDocSlugs?.size ?? 0);
  if (visibleCount <= 0) return undefined;
  return out.length > 0 ? out : undefined;
}

function sanitizePatchRecord<T>(
  input: unknown,
  allowedIds: ReadonlySet<string>,
  parseItem: (raw: Record<string, unknown>) => T | undefined,
): Record<string, T> | undefined {
  if (!isRecord(input)) return undefined;
  const out: Record<string, T> = Object.create(null) as Record<string, T>;
  let count = 0;
  for (const key of Object.getOwnPropertyNames(input)) {
    if (RESERVED_KEYS.has(key) || !allowedIds.has(key)) continue;
    const rawValue = input[key];
    if (!isRecord(rawValue) || hasReservedOwnKey(rawValue)) continue;
    const parsed = parseItem(rawValue);
    if (parsed !== undefined) {
      out[key] = parsed;
      count++;
    }
  }
  return count > 0 ? out : undefined;
}

export function sanitizeLandingOverrides(
  input: unknown,
  visibleDocSlugs: ReadonlySet<string> = BUILTIN_DOC_SLUG_SET,
): OverlayLandingOverrides | undefined {
  if (!isRecord(input) || hasReservedOwnKey(input)) return undefined;
  const out: OverlayLandingOverrides = {};

  const quickStartSubtitle = readLocalizedText(input.quickStartSubtitle);
  if (quickStartSubtitle) out.quickStartSubtitle = quickStartSubtitle;

  const journeySubtitle = readLocalizedText(input.journeySubtitle);
  if (journeySubtitle) out.journeySubtitle = journeySubtitle;

  const journeyCardsPatch = sanitizePatchRecord<OverlayJourneyCardPatch>(
    input.journeyCards,
    BUILTIN_JOURNEY_CARD_IDS,
    (raw) => {
      const patch: OverlayJourneyCardPatch = {};
      const tag = readLocalizedText(raw.tag);
      const title = readLocalizedText(raw.title);
      const desc = readLocalizedText(raw.desc);
      const bullets = readLocalizedStringArray(raw.bullets);
      const slug = readValidSlug(raw.slug, visibleDocSlugs);
      if (tag) patch.tag = tag;
      if (title) patch.title = title;
      if (desc) patch.desc = desc;
      if (bullets) patch.bullets = bullets;
      if (slug) patch.slug = slug;
      return Object.keys(patch).length > 0 ? patch : undefined;
    },
  );
  if (journeyCardsPatch) out.journeyCards = journeyCardsPatch;

  const showcaseFeaturesPatch = sanitizePatchRecord<OverlayShowcaseFeaturePatch>(
    input.showcaseFeatures,
    BUILTIN_SHOWCASE_FEATURE_IDS,
    (raw) => {
      const patch: OverlayShowcaseFeaturePatch = {};
      const tag = readLocalizedText(raw.tag);
      const title = readLocalizedText(raw.title);
      const desc = readLocalizedText(raw.desc);
      if (tag) patch.tag = tag;
      if (title) patch.title = title;
      if (desc) patch.desc = desc;
      if (isRecord(raw.primaryCta) && !hasReservedOwnKey(raw.primaryCta)) {
        const label = readLocalizedText(raw.primaryCta.label);
        const slug = readValidSlug(raw.primaryCta.slug, visibleDocSlugs);
        if (label && slug) patch.primaryCta = { label, slug };
      }
      return Object.keys(patch).length > 0 ? patch : undefined;
    },
  );
  if (showcaseFeaturesPatch) out.showcaseFeatures = showcaseFeaturesPatch;

  const topologyNodesPatch = sanitizePatchRecord<OverlayTopologyNodePatch>(
    input.topologyNodes,
    BUILTIN_TOPOLOGY_NODE_IDS,
    (raw) => {
      const patch: OverlayTopologyNodePatch = {};
      const subtitle = readLocalizedText(raw.subtitle);
      const protocolTags = readStringArray(raw.protocolTags);
      const highlights = readLocalizedStringArray(raw.highlights);
      const docSlug = readValidSlug(raw.docSlug, visibleDocSlugs);
      const docLabel = readLocalizedText(raw.docLabel);
      if (subtitle) patch.subtitle = subtitle;
      if (protocolTags) patch.protocolTags = protocolTags;
      if (highlights) patch.highlights = highlights;
      if (docSlug) patch.docSlug = docSlug;
      if (docLabel) patch.docLabel = docLabel;
      return Object.keys(patch).length > 0 ? patch : undefined;
    },
  );
  if (topologyNodesPatch) out.topologyNodes = topologyNodesPatch;

  const topologyFlowHopsPatch = sanitizePatchRecord<OverlayTopologyHopPatch>(
    input.topologyFlowHops,
    BUILTIN_TOPOLOGY_HOP_IDS,
    (raw) => {
      const edgeNote = readLocalizedText(raw.edgeNote);
      return edgeNote ? { edgeNote } : undefined;
    },
  );
  if (topologyFlowHopsPatch) out.topologyFlowHops = topologyFlowHopsPatch;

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
    const patch = Object.hasOwn(patches, key) ? patches[key] : undefined;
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
    const patch = Object.hasOwn(patches, feature.id) ? patches[feature.id] : undefined;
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
    const patch = Object.hasOwn(patches, node.id) ? patches[node.id] : undefined;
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
    const patch = Object.hasOwn(patches, hop.id) ? patches[hop.id] : undefined;
    if (!patch) return hop;
    return {
      ...hop,
      ...(patch.edgeNote ? { edgeNote: patch.edgeNote } : {}),
    };
  });
}
