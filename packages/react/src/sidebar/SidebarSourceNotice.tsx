import { useState } from 'react';
import { agentName, normalizeSourceIssueSeverity, type SourceIssue } from '@ai-pier/core';
import { Icon } from './Icon.tsx';
import type { PierLocale } from '../primitives/shared.ts';

export interface SidebarSourceNoticeProps {
  issues: readonly SourceIssue[];
  locale?: PierLocale;
  /** Optional deep link to the runtime/device management surface. */
  onOpenGuidance?: () => void;
}

// P1 partial-source degradation: the main catalog is healthy and sessions stay
// visible, so this stays a quiet amber capsule. P2 warnings (e.g. an optional
// CLI missing) render nowhere in the sidebar; P0 failures stay red blocks.
export function SidebarSourceNotice({
  issues,
  locale = 'zh',
  onOpenGuidance,
}: SidebarSourceNoticeProps) {
  const isEn = locale === 'en';
  const [open, setOpen] = useState(false);
  const errors = issues.filter(
    (issue) => normalizeSourceIssueSeverity(issue.code, issue.severity) === 'error',
  );
  if (errors.length === 0) return null;

  const agents = [...new Set(errors.map((issue) => agentName(issue.agent)))];
  const summary =
    errors.length === 1
      ? isEn
        ? `${agentName(errors[0].agent)} source degraded`
        : `${agentName(errors[0].agent)} 来源暂时异常`
      : isEn
        ? `${errors.length} sources degraded · ${agents.join(' · ')}`
        : `${errors.length} 个来源暂时异常 · ${agents.join(' · ')}`;

  return (
    <div className="source-notice" data-testid="sidebar-source-notice" data-open={open}>
      <button
        type="button"
        className="source-notice-capsule"
        aria-expanded={open}
        data-testid="sidebar-source-notice-toggle"
        onClick={() => setOpen((value) => !value)}
      >
        <Icon name="alert" size={13} />
        <span className="source-notice-text" title={summary}>
          {summary}
        </span>
        <Icon name={open ? 'chevronDown' : 'chevronRight'} size={12} />
      </button>
      {open && (
        <div className="source-notice-detail" data-testid="sidebar-source-notice-detail">
          <ul className="source-notice-list">
            {errors.map((issue, idx) => (
              <li key={`${issue.agent}:${issue.code}:${idx}`}>
                <strong>{agentName(issue.agent)}</strong>
                <span> · {issue.message}</span>
              </li>
            ))}
          </ul>
          <p className="source-notice-guidance">
            {isEn
              ? 'Existing sessions remain available. Check runtime status under Plugins → Runtimes, or confirm the device is online.'
              : '已有会话仍可正常使用。可在「插件 → 运行时」检查来源状态，或在「设备」中确认对应设备在线。'}
          </p>
          {onOpenGuidance && (
            <button
              type="button"
              className="pier-link-btn source-notice-action"
              data-testid="sidebar-source-notice-action"
              onClick={onOpenGuidance}
            >
              {isEn ? 'Open runtime management' : '前往运行时管理'}
            </button>
          )}
        </div>
      )}
    </div>
  );
}
