import type { CronRunStatus } from '../model.ts';

export function formatDateTime(iso: string | null, locale: 'zh' | 'en', timezone?: string): string {
  if (!iso) return '—';
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso;
  try {
    return new Intl.DateTimeFormat(locale === 'en' ? 'en-US' : 'zh-CN', {
      ...(timezone ? { timeZone: timezone } : {}),
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    }).format(new Date(ms));
  } catch {
    return new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
  }
}

export function formatCountdown(iso: string | null, nowMs: number, locale: 'zh' | 'en'): string {
  const isEn = locale === 'en';
  if (!iso) return '—';
  const targetMs = Date.parse(iso);
  if (!Number.isFinite(targetMs)) return '—';
  const diffSec = Math.round((targetMs - nowMs) / 1000);
  if (diffSec <= 0) return isEn ? 'due now' : '即将触发';
  if (diffSec < 60) return isEn ? `in ${diffSec}s` : `${diffSec} 秒后`;
  const mins = Math.floor(diffSec / 60);
  const secs = diffSec % 60;
  if (mins < 60) {
    return isEn ? `in ${mins}m ${secs}s` : `${mins} 分 ${secs} 秒后`;
  }
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  if (hours < 24) {
    return isEn ? `in ${hours}h ${remMins}m` : `${hours} 小时 ${remMins} 分后`;
  }
  const days = Math.floor(hours / 24);
  const remHours = hours % 24;
  return isEn ? `in ${days}d ${remHours}h` : `${days} 天 ${remHours} 小时后`;
}

export function formatRelativePast(iso: string | null, nowMs: number, locale: 'zh' | 'en'): string {
  const isEn = locale === 'en';
  if (!iso) return isEn ? 'Never' : '从未运行';
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso;
  const diffSec = Math.max(0, Math.round((nowMs - ms) / 1000));
  if (diffSec < 5) return isEn ? 'just now' : '刚刚';
  if (diffSec < 60) return isEn ? `${diffSec}s ago` : `${diffSec} 秒前`;
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return isEn ? `${mins}m ago` : `${mins} 分钟前`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return isEn ? `${hours}h ago` : `${hours} 小时前`;
  const days = Math.floor(hours / 24);
  return isEn ? `${days}d ago` : `${days} 天前`;
}

export function statusLabel(status: CronRunStatus | null, locale: 'zh' | 'en'): string {
  const isEn = locale === 'en';
  if (!status) return isEn ? 'Never run' : '未运行';
  switch (status) {
    case 'succeeded':
      return isEn ? 'Succeeded' : '成功';
    case 'failed':
      return isEn ? 'Failed' : '失败';
    case 'skipped':
      return isEn ? 'Skipped' : '跳过';
    case 'running':
      return isEn ? 'Running' : '运行中';
  }
}

export function extractErrorMessage(err: unknown): string {
  if (err instanceof Error && err.message) return err.message;
  if (typeof err === 'object' && err !== null && 'message' in err) {
    return String((err as { message: unknown }).message);
  }
  return String(err);
}

export function shortId(id: string): string {
  return id.length > 26 ? `${id.slice(0, 14)}…${id.slice(-8)}` : id;
}
