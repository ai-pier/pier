import { useEffect, useRef, useState } from 'react';
import type { PierClient } from '@ai-pier/sdk';
import { Icon } from './Icon.tsx';
import { useLocale } from './i18n.tsx';
import { problem } from './environment.ts';
import { extractRequestIdFromError } from './diagnostic-request-id.ts';

export { extractRequestIdFromError };

export interface DiagnosticBundlePayload {
  bundle: Record<string, unknown>;
  markdown: string;
  generatedAt: string;
  redacted: true;
}

export interface DiagnosticCopyButtonProps {
  client: PierClient;
  sessionId?: string;
  requestId?: string;
  errorMessage?: string;
  variant?: 'inline' | 'card';
  showDownload?: boolean;
  testId?: string;
}

function buildDownloadFilename(generatedAt?: string): string {
  const parsed = generatedAt ? new Date(generatedAt) : new Date();
  const safeDate = Number.isNaN(parsed.getTime()) ? new Date() : parsed;
  const stamp = safeDate
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}Z$/, 'Z');
  return `ai-pier-diagnostics-${stamp}.json`;
}

async function writeClipboardSafely(text: string): Promise<boolean> {
  if (typeof navigator === 'undefined' || !navigator.clipboard?.writeText) {
    return false;
  }
  return navigator.clipboard.writeText(text).then(
    () => true,
    () => false,
  );
}

function triggerJsonDownload(payload: DiagnosticBundlePayload) {
  const json = JSON.stringify(payload, null, 2) + '\n';
  const blob = new Blob([json], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = buildDownloadFilename(payload.generatedAt);
  link.rel = 'noopener';
  link.style.display = 'none';
  document.body.append(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

type FeedbackState =
  | { kind: 'idle' }
  | { kind: 'copied' }
  | { kind: 'downloaded' }
  | { kind: 'clipboard-failed' }
  | { kind: 'error'; message: string };

export function DiagnosticCopyButton({
  client,
  sessionId,
  requestId,
  errorMessage,
  variant = 'inline',
  showDownload = true,
  testId = 'diagnostic-copy-btn',
}: DiagnosticCopyButtonProps) {
  const { isEn } = useLocale();
  const [busyAction, setBusyAction] = useState<'copy' | 'download' | null>(null);
  const [feedback, setFeedback] = useState<FeedbackState>({ kind: 'idle' });
  const timerRef = useRef<number | undefined>(undefined);
  const mountedRef = useRef(true);
  const cacheKey = `${sessionId ?? ''}\u0000${requestId ?? ''}\u0000${errorMessage ?? ''}`;
  const epochRef = useRef(0);
  const cachedRef = useRef<{ key: string; payload: DiagnosticBundlePayload } | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      epochRef.current += 1;
      cachedRef.current = null;
      if (timerRef.current !== undefined) window.clearTimeout(timerRef.current);
    };
  }, []);

  useEffect(() => {
    epochRef.current += 1;
    if (cachedRef.current && cachedRef.current.key !== cacheKey) {
      cachedRef.current = null;
    }
    setBusyAction(null);
    setFeedback({ kind: 'idle' });
  }, [cacheKey]);

  function scheduleClear() {
    if (timerRef.current !== undefined) window.clearTimeout(timerRef.current);
    timerRef.current = window.setTimeout(() => {
      if (mountedRef.current) setFeedback({ kind: 'idle' });
    }, 3000);
  }

  async function fetchBundle(epoch: number): Promise<DiagnosticBundlePayload> {
    const resolvedSessionId = sessionId?.trim() || undefined;
    const resolvedRequestId = requestId?.trim() || extractRequestIdFromError(errorMessage);
    const resolvedError = errorMessage?.trim() ? errorMessage.trim().slice(0, 1000) : undefined;
    const payload = await client.requestJson<DiagnosticBundlePayload>(
      '/api/system/diagnostics/bundle',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...(resolvedSessionId && { sessionId: resolvedSessionId }),
          ...(resolvedRequestId && { requestId: resolvedRequestId }),
          ...(resolvedError && { errorMessage: resolvedError }),
        }),
      },
    );
    if (mountedRef.current && epochRef.current === epoch) {
      cachedRef.current = { key: cacheKey, payload };
    }
    return payload;
  }

  async function handleCopy() {
    if (busyAction) return;
    const epoch = epochRef.current;
    setBusyAction('copy');
    setFeedback({ kind: 'idle' });
    try {
      const payload = await fetchBundle(epoch);
      if (!mountedRef.current || epochRef.current !== epoch) return;
      const ok = await writeClipboardSafely(payload.markdown);
      if (!mountedRef.current || epochRef.current !== epoch) return;
      if (ok) {
        setFeedback({ kind: 'copied' });
        scheduleClear();
      } else {
        setFeedback({ kind: 'clipboard-failed' });
      }
    } catch (error) {
      if (!mountedRef.current || epochRef.current !== epoch) return;
      setFeedback({ kind: 'error', message: problem(error, isEn ? 'en' : 'zh') });
    } finally {
      if (mountedRef.current && epochRef.current === epoch) setBusyAction(null);
    }
  }

  async function handleDownload() {
    if (busyAction) return;
    const epoch = epochRef.current;
    setBusyAction('download');
    setFeedback({ kind: 'idle' });
    try {
      const cached = cachedRef.current?.key === cacheKey ? cachedRef.current.payload : undefined;
      const payload = cached ?? (await fetchBundle(epoch));
      if (!mountedRef.current || epochRef.current !== epoch) return;
      triggerJsonDownload(payload);
      setFeedback({ kind: 'downloaded' });
      scheduleClear();
    } catch (error) {
      if (!mountedRef.current || epochRef.current !== epoch) return;
      setFeedback({ kind: 'error', message: problem(error, isEn ? 'en' : 'zh') });
    } finally {
      if (mountedRef.current && epochRef.current === epoch) setBusyAction(null);
    }
  }

  const downloadTestId = testId.endsWith('-copy')
    ? `${testId.slice(0, -5)}-download`
    : `${testId}-download`;
  const copyLabel =
    busyAction === 'copy'
      ? isEn
        ? 'Collecting…'
        : '采集中…'
      : feedback.kind === 'copied'
        ? isEn
          ? 'Copied clues'
          : '已复制线索'
        : isEn
          ? 'Copy diagnostic info'
          : '复制排查线索';
  const downloadLabel =
    busyAction === 'download'
      ? isEn
        ? 'Exporting…'
        : '导出中…'
      : variant === 'card'
        ? isEn
          ? 'Download redacted bundle (.json)'
          : '下载脱敏诊断包 (.json)'
        : isEn
          ? 'Download .json'
          : '下载 .json';

  return (
    <div className={`diagnostic-actions is-${variant}`}>
      <div className="diagnostic-buttons">
        <button
          type="button"
          className={`diagnostic-btn${feedback.kind === 'copied' ? ' is-success' : ''}`}
          data-testid={testId}
          disabled={busyAction !== null}
          onClick={() => void handleCopy()}
        >
          <Icon name={feedback.kind === 'copied' ? 'check' : 'copy'} size={13} />
          <span>{copyLabel}</span>
        </button>
        {(showDownload || feedback.kind === 'clipboard-failed') && (
          <button
            type="button"
            className="diagnostic-btn diagnostic-btn-secondary"
            data-testid={downloadTestId}
            disabled={busyAction !== null}
            onClick={() => void handleDownload()}
          >
            <Icon name="code" size={13} />
            <span>{downloadLabel}</span>
          </button>
        )}
      </div>
      {feedback.kind === 'downloaded' && (
        <span role="status" className="diagnostic-feedback">
          {isEn ? 'Redacted .json downloaded' : '已导出脱敏诊断包 (.json)'}
        </span>
      )}
      {feedback.kind === 'clipboard-failed' && (
        <span role="alert" className="diagnostic-feedback is-error">
          {isEn
            ? 'Clipboard blocked; download the .json bundle instead.'
            : '浏览器限制了剪贴板写入，可点击下载 .json 诊断包。'}
        </span>
      )}
      {feedback.kind === 'error' && (
        <span role="alert" className="diagnostic-feedback is-error">
          {feedback.message}
        </span>
      )}
    </div>
  );
}

export function ProblemDiagnosticAlert({
  client,
  sessionId,
  requestId,
  message,
  className = 'problem',
  testId,
  buttonTestId,
}: {
  client: PierClient;
  sessionId?: string;
  requestId?: string;
  message: string;
  className?: string;
  testId?: string;
  buttonTestId?: string;
}) {
  return (
    <div role="alert" className={`${className} problem-with-diagnostic`} data-testid={testId}>
      <span>{message}</span>
      <DiagnosticCopyButton
        client={client}
        sessionId={sessionId}
        requestId={requestId}
        errorMessage={message}
        variant="inline"
        showDownload={false}
        testId={buttonTestId}
      />
    </div>
  );
}
