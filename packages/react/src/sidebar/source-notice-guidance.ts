import { normalizeSourceIssueSeverity, type SourceIssue } from '@ai-pier/core';
import type { PierLocale } from '../primitives/shared.ts';

const DISCONNECTED_SOURCE_CODES = new Set([
  'delivery_unknown',
  'broker_detached',
  'runtime_unavailable',
  'source_unavailable',
]);

export function resolveSidebarSourceGuidance(
  issues: readonly SourceIssue[],
  locale: PierLocale = 'zh',
): string {
  const isEn = locale === 'en';
  const hasDisconnected = issues.some(
    (issue) =>
      normalizeSourceIssueSeverity(issue.code, issue.severity) === 'error' &&
      DISCONNECTED_SOURCE_CODES.has(issue.code),
  );
  if (hasDisconnected) {
    return isEn
      ? 'Sessions from affected sources cannot be opened until the connection recovers; other healthy sources remain available. Refresh later, check runtime status under Plugins → Runtimes, or confirm the device is online.'
      : '受影响来源的会话在连接恢复前暂时无法打开，其他正常来源不受影响。可稍后刷新，或在「插件 → 运行时」检查运行时状态、「设备」中确认对应设备在线。';
  }
  return isEn
    ? 'Sessions from other healthy sources remain available; affected sources may be temporarily unavailable. Check runtime status under Plugins → Runtimes, or confirm the device is online.'
    : '其他正常来源的会话仍可正常使用，受影响来源可能暂时无法刷新。可在「插件 → 运行时」检查来源状态，或在「设备」中确认对应设备在线。';
}
