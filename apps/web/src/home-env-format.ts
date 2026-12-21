import { nativeProviderId } from '@ai-pier/core';
import { effortNames, effortNamesEn } from './execution-labels.ts';

const POSIX_HOME_RE = /^(?:\/[^/]+)?\/(?:home|Users)\/[^/]+$/;
const POSIX_HOME_CHILD_RE = /^((?:\/[^/]+)?\/(?:home|Users)\/[^/]+)\/(.+)$/;

/**
 * Format a working directory path for compact display so the trailing project
 * folder name is always legible instead of truncating into `/home/xu...`.
 */
export function formatCompactCwd(dirPath: string, home?: string): string {
  const trimmed = dirPath.trim();
  if (!trimmed) return '';

  const isWindows =
    /^[A-Za-z]:[\\/]/.test(trimmed) || (trimmed.includes('\\') && !trimmed.includes('/'));
  if (isWindows) {
    const normalized = trimmed.replace(/\//g, '\\').replace(/\\+$/, '');
    if (/^[A-Za-z]:$/.test(normalized)) return `${normalized}\\`;
    const parts = normalized.split('\\').filter(Boolean);
    if (parts.length <= 1) return normalized;
    const cleanHome = home?.trim().replace(/\//g, '\\').replace(/\\+$/, '');
    if (cleanHome && normalized.toLowerCase() === cleanHome.toLowerCase()) {
      return '~';
    }
    if (parts.length === 2) return `${parts[0]}\\${parts[1]}`;
    return `…\\${parts[parts.length - 1]}`;
  }

  if (trimmed === '~' || trimmed === '~/') return '~';
  if (trimmed.startsWith('~/')) {
    const rest = trimmed.slice(2).replace(/\/+$/, '');
    if (!rest) return '~';
    const segments = rest.split('/').filter(Boolean);
    return segments.length === 1 ? `~/${segments[0]}` : `…/${segments[segments.length - 1]}`;
  }

  const normalized = trimmed.replace(/\/+$/, '') || '/';
  if (normalized === '/') return '/';

  const cleanHome = home?.trim().replace(/\/+$/, '');
  if (cleanHome && cleanHome !== '/') {
    if (normalized === cleanHome) return '~';
    if (normalized.startsWith(`${cleanHome}/`)) {
      const rel = normalized
        .slice(cleanHome.length + 1)
        .split('/')
        .filter(Boolean);
      return rel.length === 1 ? `~/${rel[0]}` : `…/${rel[rel.length - 1]}`;
    }
  }

  if (POSIX_HOME_RE.test(normalized)) {
    return '~';
  }
  const homeMatch = normalized.match(POSIX_HOME_CHILD_RE);
  if (homeMatch) {
    const rel = homeMatch[2].split('/').filter(Boolean);
    return rel.length === 1 ? `~/${rel[0]}` : `…/${rel[rel.length - 1]}`;
  }

  const segments = normalized.split('/').filter(Boolean);
  if (segments.length === 1) {
    return normalized.startsWith('/') ? `/${segments[0]}` : segments[0];
  }
  if (segments.length === 2 && normalized.startsWith('/') && normalized.length <= 20) {
    return normalized;
  }
  return `…/${segments[segments.length - 1]}`;
}

/**
 * Strip redundant "事项：" / "Matter: " prefix when rendering next to a dedicated
 * matter icon in the compact environment summary bar.
 */
export function formatMatterSummaryLabel(label: string): string {
  const trimmed = label.trim();
  if (!trimmed) return '';
  return trimmed.replace(/^(?:事项[：:]\s*|Matter:\s*)/i, '').trim() || trimmed;
}

export function isNativePresetProvider(providerId?: string): boolean {
  return !providerId || providerId === nativeProviderId;
}

export interface ExecutionPresetDisplayInput {
  label?: string;
  providerId?: string;
  providerLabel?: string;
  model?: string;
  modelLabel?: string;
  effort?: string;
}

export interface ExecutionPresetDisplayOptions {
  runtime: string;
  permission?: string;
  isEn: boolean;
  unavailableReason?: string;
}

export interface ExecutionPresetDisplay {
  provider?: string;
  summary: string;
  title: string;
}

/**
 * Build concise preset chip copy. Native presets omit redundant "原生（默认）"
 * prefixes since <AgentLogo> already identifies the runtime; proxy presets keep
 * their provider channel name up front.
 */
export function formatExecutionPresetDisplay(
  preset: ExecutionPresetDisplayInput,
  { runtime, permission, isEn, unavailableReason }: ExecutionPresetDisplayOptions,
): ExecutionPresetDisplay {
  const native = isNativePresetProvider(preset.providerId);
  const provider = native ? undefined : preset.providerLabel || preset.providerId;
  const model = preset.modelLabel || preset.model;
  const efforts = isEn ? effortNamesEn : effortNames;
  const effort = preset.effort ? efforts[preset.effort] || preset.effort : undefined;

  const summaryParts = provider
    ? [provider, model, effort, permission]
    : model
      ? [model, effort, permission]
      : [runtime, effort, permission];
  const summary = summaryParts.filter(Boolean).join(' · ') || runtime;

  const title = [preset.label, runtime, provider, model, effort, permission, unavailableReason]
    .filter(Boolean)
    .join(' · ');

  return { provider, summary, title };
}
