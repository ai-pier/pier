import { useEffect, useRef, useState } from 'react';
import { Icon } from '../Icon.tsx';
import type { UiLocale } from '../i18n.tsx';
import { copyTextSafely } from './docs-browser-utils.ts';

type CopyState = 'idle' | 'copied' | 'error';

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
  const [copyState, setCopyState] = useState<CopyState>('idle');
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    };
  }, []);

  const idleLabel =
    kind === 'prompt'
      ? locale === 'en'
        ? 'Copy prompt'
        : '复制指令'
      : locale === 'en'
        ? 'Copy'
        : '复制';
  const statusLabel =
    copyState === 'copied'
      ? locale === 'en'
        ? 'Copied'
        : '已复制'
      : copyState === 'error'
        ? locale === 'en'
          ? 'Copy blocked'
          : '复制受限'
        : idleLabel;

  const handleCopy = async () => {
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    const result = await copyTextSafely(code);
    setCopyState(result.ok ? 'copied' : 'error');
    timerRef.current = window.setTimeout(() => {
      setCopyState('idle');
      timerRef.current = null;
    }, 2000);
  };

  return (
    <div className={'hero-code-box' + (kind === 'prompt' ? ' is-prompt' : '')}>
      <button
        type="button"
        className={'docs-copy-btn hero-copy-btn' + (copyState === 'error' ? ' is-copy-error' : '')}
        data-testid={testId}
        data-copy-state={copyState}
        onClick={() => void handleCopy()}
      >
        <Icon
          name={copyState === 'copied' ? 'check' : copyState === 'error' ? 'alert' : 'copy'}
          size={12}
        />
        <span>{statusLabel}</span>
      </button>
      <pre>
        <code>{code}</code>
      </pre>
    </div>
  );
}
