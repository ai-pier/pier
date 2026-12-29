import { useState } from 'react';
import { Icon } from '../Icon.tsx';
import type { UiLocale } from '../i18n.tsx';

export function CopySnippetBox({
  code,
  locale,
  kind = 'command',
  testId = 'qs-copy-btn',
}: {
  code: string;
  locale: UiLocale;
  kind?: 'command' | 'prompt';
  testId?: string;
}) {
  const [copied, setCopied] = useState(false);
  const copyLabel =
    kind === 'prompt'
      ? locale === 'en'
        ? 'Copy prompt'
        : '复制指令'
      : locale === 'en'
        ? 'Copy'
        : '复制';

  return (
    <div className={'hero-code-box' + (kind === 'prompt' ? ' is-prompt' : '')}>
      <button
        type="button"
        className="docs-copy-btn hero-copy-btn"
        data-testid={testId}
        onClick={() => {
          void navigator.clipboard?.writeText(code).then(() => {
            setCopied(true);
            setTimeout(() => setCopied(false), 1600);
          });
        }}
      >
        <Icon name={copied ? 'check' : 'copy'} size={12} />
        <span>{copied ? (locale === 'en' ? 'Copied' : '已复制') : copyLabel}</span>
      </button>
      <pre>
        <code>{code}</code>
      </pre>
    </div>
  );
}
