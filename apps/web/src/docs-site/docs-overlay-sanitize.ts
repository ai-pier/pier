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

export type OverlaySimulatorScenarioId =
  | 'general_matter'
  | 'mobile_parallel_dev'
  | 'ai_native_observe';

export type OverlaySimulatorNodeStatus =
  | 'idle'
  | 'running'
  | 'needs_decision'
  | 'done'
  | 'blocked_guard';

export type OverlaySimulatorCtaKind =
  | 'approve_decision'
  | 'preview_artifact'
  | 'open_mention'
  | 'trigger_handover'
  | 'next';

export interface OverlaySimulatorPostActionNodePatch {
  nodeId: string;
  badge: Record<UiLocale, string>;
  status: OverlaySimulatorNodeStatus;
}

export interface OverlaySimulatorStepOverride {
  id: string;
  label?: Record<UiLocale, string>;
  headline?: Record<UiLocale, string>;
  detail?: Record<UiLocale, string>;
  activeNodes?: ReadonlyArray<{
    id: string;
    title: Record<UiLocale, string>;
    badge: Record<UiLocale, string>;
    status: OverlaySimulatorNodeStatus;
  }>;
  cta?: {
    kind: OverlaySimulatorCtaKind;
    label: Record<UiLocale, string>;
    feedback: Record<UiLocale, string>;
    postActionNodePatch?: OverlaySimulatorPostActionNodePatch;
  };
}

export interface OverlaySimulatorScenarioOverride {
  title?: Record<UiLocale, string>;
  subtitle?: Record<UiLocale, string>;
  badge?: Record<UiLocale, string>;
  assistPrompt?: Record<UiLocale, string>;
  observeNote?: Record<UiLocale, string>;
  steps?: readonly OverlaySimulatorStepOverride[];
}

export interface DocsOverlayManifest {
  siteBadge?: Record<UiLocale, string>;
  extraGroups?: OverlayDocGroup[];
  extraDocs?: OverlayDocItem[];
  extraQuickStartTabs?: OverlayQuickStartTab[];
  hiddenQuickStartTabIds?: string[];
  replaceQuickStartTabs?: boolean;
  simulatorOverrides?: Partial<
    Record<OverlaySimulatorScenarioId, OverlaySimulatorScenarioOverride>
  >;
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

const VALID_SIMULATOR_SCENARIOS = new Set<OverlaySimulatorScenarioId>([
  'general_matter',
  'mobile_parallel_dev',
  'ai_native_observe',
]);
const VALID_SIMULATOR_STATUSES = new Set<OverlaySimulatorNodeStatus>([
  'idle',
  'running',
  'needs_decision',
  'done',
  'blocked_guard',
]);
const VALID_SIMULATOR_CTA_KINDS = new Set<OverlaySimulatorCtaKind>([
  'approve_decision',
  'preview_artifact',
  'open_mention',
  'trigger_handover',
  'next',
]);

function sanitizePostActionNodePatch(
  rawPatch: unknown,
): OverlaySimulatorPostActionNodePatch | undefined {
  if (!isRecord(rawPatch) || typeof rawPatch.nodeId !== 'string' || !rawPatch.nodeId.trim()) {
    return undefined;
  }
  if (
    typeof rawPatch.status !== 'string' ||
    !VALID_SIMULATOR_STATUSES.has(rawPatch.status as OverlaySimulatorNodeStatus)
  ) {
    return undefined;
  }
  const badge = readLocalizedText(rawPatch.badge);
  if (!badge) return undefined;
  return {
    nodeId: rawPatch.nodeId.trim(),
    badge,
    status: rawPatch.status as OverlaySimulatorNodeStatus,
  };
}

function sanitizeSimulatorOverrides(
  input: unknown,
): Partial<Record<OverlaySimulatorScenarioId, OverlaySimulatorScenarioOverride>> | undefined {
  if (!isRecord(input)) return undefined;
  const out: Partial<Record<OverlaySimulatorScenarioId, OverlaySimulatorScenarioOverride>> = {};
  for (const [key, raw] of Object.entries(input)) {
    if (!VALID_SIMULATOR_SCENARIOS.has(key as OverlaySimulatorScenarioId) || !isRecord(raw)) {
      continue;
    }
    const scenarioId = key as OverlaySimulatorScenarioId;
    const title = readLocalizedText(raw.title);
    const subtitle = readLocalizedText(raw.subtitle);
    const badge = readLocalizedText(raw.badge);
    const assistPrompt = readLocalizedText(raw.assistPrompt);
    const observeNote = readLocalizedText(raw.observeNote);
    const steps: OverlaySimulatorStepOverride[] = [];
    if (Array.isArray(raw.steps)) {
      for (const rawStep of raw.steps) {
        if (!isRecord(rawStep) || typeof rawStep.id !== 'string' || !rawStep.id.trim()) continue;
        const label = readLocalizedText(rawStep.label);
        const headline = readLocalizedText(rawStep.headline);
        const detail = readLocalizedText(rawStep.detail);
        let activeNodes: OverlaySimulatorStepOverride['activeNodes'];
        if (Array.isArray(rawStep.activeNodes)) {
          const parsedNodes: NonNullable<OverlaySimulatorStepOverride['activeNodes']>[number][] =
            [];
          for (const rawNode of rawStep.activeNodes) {
            if (!isRecord(rawNode) || typeof rawNode.id !== 'string' || !rawNode.id.trim()) {
              continue;
            }
            if (
              typeof rawNode.status !== 'string' ||
              !VALID_SIMULATOR_STATUSES.has(rawNode.status as OverlaySimulatorNodeStatus)
            ) {
              continue;
            }
            const nodeTitle = readLocalizedText(rawNode.title);
            const nodeBadge = readLocalizedText(rawNode.badge);
            if (!nodeTitle || !nodeBadge) continue;
            parsedNodes.push({
              id: rawNode.id.trim(),
              title: nodeTitle,
              badge: nodeBadge,
              status: rawNode.status as OverlaySimulatorNodeStatus,
            });
          }
          if (parsedNodes.length > 0) activeNodes = parsedNodes;
        }
        let cta: OverlaySimulatorStepOverride['cta'];
        if (isRecord(rawStep.cta) && typeof rawStep.cta.kind === 'string') {
          const ctaKind = rawStep.cta.kind as OverlaySimulatorCtaKind;
          const ctaLabel = readLocalizedText(rawStep.cta.label);
          const ctaFeedback = readLocalizedText(rawStep.cta.feedback);
          const postActionNodePatch = sanitizePostActionNodePatch(rawStep.cta.postActionNodePatch);
          if (VALID_SIMULATOR_CTA_KINDS.has(ctaKind) && ctaLabel && ctaFeedback) {
            cta = {
              kind: ctaKind,
              label: ctaLabel,
              feedback: ctaFeedback,
              ...(postActionNodePatch ? { postActionNodePatch } : {}),
            };
          }
        }
        steps.push({
          id: rawStep.id.trim(),
          ...(label ? { label } : {}),
          ...(headline ? { headline } : {}),
          ...(detail ? { detail } : {}),
          ...(activeNodes ? { activeNodes } : {}),
          ...(cta ? { cta } : {}),
        });
      }
    }
    out[scenarioId] = {
      ...(title ? { title } : {}),
      ...(subtitle ? { subtitle } : {}),
      ...(badge ? { badge } : {}),
      ...(assistPrompt ? { assistPrompt } : {}),
      ...(observeNote ? { observeNote } : {}),
      ...(steps.length > 0 ? { steps } : {}),
    };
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
  const simulatorOverrides = sanitizeSimulatorOverrides(input.simulatorOverrides);

  return {
    ...(siteBadge ? { siteBadge } : {}),
    extraGroups,
    extraDocs,
    extraQuickStartTabs,
    ...(hiddenQuickStartTabIds.length ? { hiddenQuickStartTabIds } : {}),
    ...(replaceQuickStartTabs ? { replaceQuickStartTabs: true } : {}),
    ...(simulatorOverrides ? { simulatorOverrides } : {}),
  };
}
