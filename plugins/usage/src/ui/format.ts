import type { PierSidePaneClient } from '@ai-pier/core/plugin';
import { UsageClient, type UsageJsonClient } from '../client.ts';
import type {
  UsageDeviceSyncStatus,
  UsageGroupBy,
  UsageRangePreset,
  UsageSplitBy,
} from '../model.ts';

export type UsageLocale = 'zh' | 'en';
export type UsageTheme = 'light' | 'dark';

export type UsageClientLike =
  | UsageClient
  | UsageJsonClient
  | PierSidePaneClient
  | {
      baseUrl?: string;
      hubOrigin?: string;
      token?: string;
      fetch?: typeof fetch;
    };

export function resolveUsageClient(input: {
  client?: UsageClientLike;
  hubOrigin?: string;
  token?: string;
  fetch?: typeof fetch;
}): UsageClient {
  if (input.client instanceof UsageClient) return input.client;
  if (
    input.client &&
    'requestJson' in input.client &&
    typeof input.client.requestJson === 'function'
  ) {
    return new UsageClient(input.client);
  }
  if (input.client && 'request' in input.client && typeof input.client.request === 'function') {
    const req = input.client.request.bind(input.client);
    return new UsageClient({
      requestJson: <T>(path: string, init?: RequestInit) => req<T>(path, init),
    });
  }
  const base = (
    input.hubOrigin ??
    (input.client && 'hubOrigin' in input.client ? input.client.hubOrigin : undefined) ??
    (input.client && 'baseUrl' in input.client ? input.client.baseUrl : undefined) ??
    ''
  ).replace(/\/$/, '');
  const token =
    input.token ?? (input.client && 'token' in input.client ? input.client.token : undefined) ?? '';
  const transport =
    input.fetch ??
    (input.client && 'fetch' in input.client ? input.client.fetch : undefined) ??
    ((u: RequestInfo | URL, init?: RequestInit) => globalThis.fetch(u, init));

  return new UsageClient({
    async requestJson<T>(path: string, init?: RequestInit): Promise<T> {
      const headers = new Headers(init?.headers);
      if (token) headers.set('Authorization', `Bearer ${token}`);
      const res = await transport(base + path, {
        ...init,
        headers,
        cache: 'no-store',
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        const msg =
          (body as { error?: { message?: string } })?.error?.message ||
          `HTTP ${res.status} ${res.statusText}`;
        throw new Error(msg);
      }
      return res.json() as Promise<T>;
    },
  });
}

export const SERIES_COLORS_LIGHT = [
  '#2563eb',
  '#0d9488',
  '#d97706',
  '#7c3aed',
  '#db2777',
  '#059669',
] as const;

export const SERIES_COLORS_DARK = [
  '#60a5fa',
  '#2dd4bf',
  '#fbbf24',
  '#a78bfa',
  '#f472b6',
  '#34d399',
] as const;

export const SERIES_OTHER_LIGHT = '#94a3b8';
export const SERIES_OTHER_DARK = '#64748b';

export function seriesColor(index: number, key: string, theme: UsageTheme): string {
  if (key === '__other__') return theme === 'dark' ? SERIES_OTHER_DARK : SERIES_OTHER_LIGHT;
  const palette = theme === 'dark' ? SERIES_COLORS_DARK : SERIES_COLORS_LIGHT;
  return palette[index % palette.length];
}

export function formatTokens(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0';
  if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(2)}B`;
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 10_000) return `${(n / 1_000).toFixed(1)}k`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(2)}k`;
  return String(Math.round(n));
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const kb = 1024;
  const mb = kb * 1024;
  const gb = mb * 1024;
  if (bytes >= gb) return `${(bytes / gb).toFixed(2)} GB`;
  if (bytes >= mb) return `${(bytes / mb).toFixed(1)} MB`;
  if (bytes >= kb) return `${Math.round(bytes / kb)} KB`;
  return `${Math.round(bytes)} B`;
}

export function formatExactNumber(n: number): string {
  return Math.round(n).toLocaleString('en-US');
}

export function formatPercent(ratio: number): string {
  if (!Number.isFinite(ratio) || ratio <= 0) return '0%';
  const pct = ratio * 100;
  return pct >= 99.95 ? '100%' : pct >= 10 ? `${Math.round(pct)}%` : `${pct.toFixed(1)}%`;
}

export function detectBrowserTimezone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

export function formatRangeLabel(preset: UsageRangePreset, locale: UsageLocale): string {
  const en: Record<UsageRangePreset, string> = {
    today: 'Today',
    '7d': '7D',
    '30d': '30D',
    '90d': '90D',
    '365d': '1Y',
    all: 'All',
  };
  const zh: Record<UsageRangePreset, string> = {
    today: '今日',
    '7d': '7天',
    '30d': '30天',
    '90d': '90天',
    '365d': '全年',
    all: '全部',
  };
  return locale === 'en' ? en[preset] : zh[preset];
}

export function formatGroupLabel(groupBy: UsageGroupBy, locale: UsageLocale): string {
  const en: Record<UsageGroupBy, string> = {
    channel: 'Channel',
    runtime: 'Runtime',
    model: 'Model',
    project: 'Project',
    device: 'Device',
    session: 'Session',
  };
  const zh: Record<UsageGroupBy, string> = {
    channel: '通道',
    runtime: '运行时',
    model: '模型',
    project: '项目',
    device: '设备',
    session: '会话',
  };
  return locale === 'en' ? en[groupBy] : zh[groupBy];
}

export function formatSplitLabel(splitBy: UsageSplitBy, locale: UsageLocale): string {
  const en: Record<UsageSplitBy, string> = {
    none: 'Total',
    channel: 'Channel',
    runtime: 'Runtime',
    model: 'Model',
    device: 'Device',
  };
  const zh: Record<UsageSplitBy, string> = {
    none: '总计',
    channel: '按通道',
    runtime: '按运行时',
    model: '按模型',
    device: '按设备',
  };
  return locale === 'en' ? en[splitBy] : zh[splitBy];
}

export function formatChannelKindTag(kind: string | undefined, locale: UsageLocale): string {
  if (!kind) return '';
  const en: Record<string, string> = {
    direct: 'Native',
    provider_custom: 'Proxy',
    provider_extension: 'Extension',
    runtime_configured: 'CLI Config',
    inferred: 'Inferred',
  };
  const zh: Record<string, string> = {
    direct: '原生直连',
    provider_custom: '代理通道',
    provider_extension: '扩展通道',
    runtime_configured: 'CLI 配置',
    inferred: '推断外部',
  };
  return (locale === 'en' ? en[kind] : zh[kind]) ?? kind;
}

export function formatBucketTick(bucket: string, granularity: 'hour' | 'day'): string {
  if (granularity === 'hour') {
    const idx = bucket.indexOf('T');
    return idx >= 0 ? bucket.slice(idx + 1, idx + 6) : bucket;
  }
  return bucket.length >= 10 ? bucket.slice(5, 10) : bucket;
}

export function formatDeviceSyncStatus(
  status: UsageDeviceSyncStatus | undefined,
  locale: UsageLocale,
): string {
  const en: Record<UsageDeviceSyncStatus, string> = {
    local: 'Local',
    synced: 'Online',
    syncing: 'Syncing',
    offline_cached: 'Offline · Cached',
    offline: 'Offline',
    unsupported: 'No plugin',
    error: 'Sync error',
    pending: 'Pending',
  };
  const zh: Record<UsageDeviceSyncStatus, string> = {
    local: '本机',
    synced: '在线',
    syncing: '同步中',
    offline_cached: '离线缓存',
    offline: '离线',
    unsupported: '未启用',
    error: '同步异常',
    pending: '待同步',
  };
  if (!status) return locale === 'en' ? 'Unknown' : '未知';
  return locale === 'en' ? en[status] : zh[status];
}

export function formatRelativeSyncTime(
  iso: string | null | undefined,
  locale: UsageLocale,
  nowMs = Date.now(),
): string {
  if (!iso) return locale === 'en' ? 'never' : '未同步';
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return iso;
  const diffSec = Math.max(0, Math.floor((nowMs - parsed) / 1000));
  if (diffSec < 60) return locale === 'en' ? 'just now' : '刚刚';
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return locale === 'en' ? `${mins}m ago` : `${mins}分钟前`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return locale === 'en' ? `${hours}h ago` : `${hours}小时前`;
  const days = Math.floor(hours / 24);
  return locale === 'en' ? `${days}d ago` : `${days}天前`;
}

export function triggerFileDownload(filename: string, content: string, mimeType: string) {
  if (typeof document === 'undefined' || typeof URL === 'undefined') return;
  const blob = new Blob([content], { type: mimeType });
  const href = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = href;
  a.download = filename;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(href), 1000);
}
