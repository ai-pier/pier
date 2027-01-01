import type { ComponentPropsWithoutRef } from 'react';
import type { GithubAlertType } from './rich-content/github-alerts.ts';

const ALERT_TITLES: Readonly<Record<GithubAlertType, string>> = {
  note: 'Note',
  tip: 'Tip',
  important: 'Important',
  warning: 'Warning',
  caution: 'Caution',
};

function isGithubAlertType(value: unknown): value is GithubAlertType {
  return (
    value === 'note' ||
    value === 'tip' ||
    value === 'important' ||
    value === 'warning' ||
    value === 'caution'
  );
}

function AlertIcon({ type }: { type: GithubAlertType }) {
  return (
    <svg
      className="markdown-alert-icon"
      aria-hidden="true"
      width="15"
      height="15"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      {type === 'note' ? (
        <>
          <circle cx="12" cy="12" r="10" />
          <path d="M12 16v-4" />
          <path d="M12 8h.01" />
        </>
      ) : type === 'tip' ? (
        <>
          <path d="M9 18h6" />
          <path d="M10 22h4" />
          <path d="M12 2a7 7 0 0 0-4 12.7c.6.5 1 1.3 1 2.1V17h6v-.2c0-.8.4-1.6 1-2.1A7 7 0 0 0 12 2z" />
        </>
      ) : type === 'important' ? (
        <>
          <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
          <path d="M12 8v4" />
          <path d="M12 16h.01" />
        </>
      ) : type === 'warning' ? (
        <>
          <path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z" />
          <path d="M12 9v4" />
          <path d="M12 17h.01" />
        </>
      ) : (
        <>
          <polygon points="7.86 2 16.14 2 22 7.86 22 16.14 16.14 22 7.86 22 2 16.14 2 7.86 7.86 2" />
          <path d="M12 8v4" />
          <path d="M12 16h.01" />
        </>
      )}
    </svg>
  );
}

type BlockquoteProps = ComponentPropsWithoutRef<'blockquote'> & {
  node?: unknown;
  'data-alert-type'?: string;
};

export function MarkdownBlockquote({
  children,
  className,
  node: _node,
  'data-alert-type': alertType,
  ...rest
}: BlockquoteProps) {
  if (!isGithubAlertType(alertType)) {
    return (
      <blockquote className={className} {...rest}>
        {children}
      </blockquote>
    );
  }
  return (
    <blockquote
      className={className || `markdown-alert markdown-alert-${alertType}`}
      data-alert-type={alertType}
      data-testid="markdown-alert"
      {...rest}
    >
      <p className="markdown-alert-title">
        <AlertIcon type={alertType} />
        <span>{ALERT_TITLES[alertType]}</span>
      </p>
      <div className="markdown-alert-body">{children}</div>
    </blockquote>
  );
}
