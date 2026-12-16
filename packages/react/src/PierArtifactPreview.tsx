import { useEffect, useMemo, useRef, useState } from 'react';
import type { SessionArtifact } from '@ai-pier/core';
import type { HLJSApi } from 'highlight.js';
import { ImageViewport } from './ImageViewport.tsx';
import { RichText } from './flow/RichText.tsx';
import { formatLineSuffix, type FileLinkRef } from './flow/file-link.ts';

export interface PierArtifactLoader {
  readArtifact(
    sessionId: string,
    filePath: string,
    options?: { signal?: AbortSignal },
  ): Promise<SessionArtifact>;
}

export type ArtifactViewMode = 'preview' | 'source';

export interface PierArtifactPreviewProps {
  client: PierArtifactLoader;
  sessionId: string;
  path: string;
  name?: string;
  startLine?: number;
  endLine?: number;
  locale?: 'zh' | 'en';
  theme?: 'light' | 'dark';
  /** Increment to force re-fetching the artifact from the server. */
  refreshKey?: number;
  /** Controlled view mode for HTML / Markdown artifacts. */
  viewMode?: ArtifactViewMode;
  onViewModeChange?: (mode: ArtifactViewMode) => void;
  /** Reports the loaded artifact metadata to the parent container (e.g. PierSidePane). */
  onArtifactLoaded?: (artifact: SessionArtifact) => void;
  /** Show built-in action toolbar (default true; set false when hosted inside PierSidePane Row 2). */
  showToolbar?: boolean;
  /**
   * Optional URL to a dedicated opaque-origin HTML sandbox bootstrap page (served with its own
   * `Content-Security-Policy: sandbox allow-scripts; ...`) so HTML prototypes with inline scripts
   * work under hosts enforcing strict parent `script-src 'self'` CSP without weakening the host CSP.
   * When omitted, renders via `<iframe sandbox="allow-scripts" srcDoc={...}>`.
   */
  htmlSandboxUrl?: string;
  /** Handle nested `file://` links inside Markdown previews. */
  onOpenFile?: (ref: FileLinkRef) => void;
  className?: string;
}

interface ErrorDetails {
  status?: number;
  code?: string;
  message?: string;
}

function extractErrorDetails(error: unknown): ErrorDetails {
  if (!error || typeof error !== 'object') {
    return { message: typeof error === 'string' ? error : undefined };
  }
  const record = error as Record<string, unknown>;
  return {
    status: typeof record.status === 'number' ? record.status : undefined,
    code: typeof record.code === 'string' ? record.code : undefined,
    message: typeof record.message === 'string' ? record.message : undefined,
  };
}

function describeArtifactError(
  error: unknown,
  locale: 'zh' | 'en',
): { title: string; detail: string; status?: number; code?: string; retryable: boolean } {
  const isEn = locale === 'en';
  const { status, code, message } = extractErrorDetails(error);

  if (status === 403) {
    if (code === 'artifact_forbidden') {
      return {
        title: isEn ? 'Sensitive file blocked' : '已拦截敏感文件',
        detail: isEn
          ? 'Security policy blocks previewing keys, credentials, environment files, and other sensitive paths.'
          : '出于安全策略，禁止预览密钥、凭据、环境变量等敏感文件。',
        status,
        code,
        retryable: false,
      };
    }
    if (code === 'artifact_not_referenced') {
      return {
        title: isEn ? 'File not referenced in session' : '文件未在会话中引用',
        detail: isEn
          ? 'Only files explicitly referenced in this session transcript can be previewed.'
          : '仅允许预览当前会话消息记录中真实引用过的文件路径。',
        status,
        code,
        retryable: false,
      };
    }
    if (code === 'artifact_not_regular_file') {
      return {
        title: isEn ? 'Unsupported file target' : '无法预览该路径',
        detail: isEn
          ? 'Only regular files can be previewed (directories and special files are blocked).'
          : '仅支持预览常规文件（不支持目录或特殊设备文件）。',
        status,
        code,
        retryable: false,
      };
    }
    return {
      title: isEn ? 'Preview not permitted' : '无权预览该产物',
      detail: isEn
        ? 'Your current permission level or shared guest session does not allow reading this artifact.'
        : '当前访问权限或分享访客模式不允许读取该产物文件。',
      status,
      code,
      retryable: false,
    };
  }

  if (status === 404) {
    return {
      title: isEn ? 'File not found' : '文件不存在或已失效',
      detail: isEn
        ? 'The artifact no longer exists on its host device or its symlink is broken.'
        : '目标产物文件在原设备上不存在、已被移除或软链已失效。',
      status,
      code,
      retryable: true,
    };
  }

  if (status === 413 || code === 'artifact_too_large') {
    return {
      title: isEn ? 'File exceeds preview limit' : '文件超过预览大小上限',
      detail: isEn
        ? 'Files larger than 2 MiB (text/code) or 5 MiB (images) cannot be previewed inline.'
        : '文本/代码产物上限 2 MiB，图片产物上限 5 MiB，暂不支持在线预览。',
      status: status ?? 413,
      code: code ?? 'artifact_too_large',
      retryable: false,
    };
  }

  if (status === 415 || code === 'artifact_unsupported_binary') {
    return {
      title: isEn ? 'Binary file not supported' : '暂不支持二进制文件预览',
      detail: isEn
        ? 'This file appears to be binary and cannot be rendered as text or an image.'
        : '检测到该文件为二进制格式，无法作为文本或图片渲染。',
      status: status ?? 415,
      code: code ?? 'artifact_unsupported_binary',
      retryable: false,
    };
  }

  if (status === 501 || code === 'artifact_unsupported') {
    return {
      title: isEn ? 'Artifact preview unsupported by node' : '远端节点暂不支持产物预览',
      detail: isEn
        ? 'The remote device hosting this session runs an older node version. Upgrade it to enable artifact previews.'
        : '该会话所在设备运行的是旧版节点，请升级节点后再试。',
      status: status ?? 501,
      code: code ?? 'artifact_unsupported',
      retryable: true,
    };
  }

  return {
    title: isEn ? 'Unable to load artifact' : '无法加载产物文件',
    detail:
      message ||
      (isEn
        ? 'An unexpected error occurred while reading the artifact.'
        : '读取目标产物时发生异常，请稍后重试。'),
    status,
    code,
    retryable: true,
  };
}

const languageFallbackMap: Readonly<Record<string, string>> = {
  tsx: 'typescript',
  jsx: 'javascript',
  vue: 'xml',
  svelte: 'xml',
  jsonc: 'json',
  toml: 'ini',
  html: 'xml',
  htm: 'xml',
  sh: 'bash',
  zsh: 'bash',
};

function resolveHljsLanguage(engine: HLJSApi, language?: string): string | undefined {
  if (!language) return undefined;
  const lower = language.toLowerCase();
  if (engine.getLanguage(lower)) return lower;
  const fallback = languageFallbackMap[lower];
  if (fallback && engine.getLanguage(fallback)) return fallback;
  return undefined;
}

/**
 * Split syntax-highlighted HTML by newline while closing and reopening active `<span>` tags
 * on every line so multi-line tokens (comments, template strings) produce valid per-line DOM.
 */
function splitHighlightedHtmlByLine(html: string): string[] {
  const rawLines = html.split('\n');
  const openTags: string[] = [];
  const tagPattern = /<\/?span(?:\s+[^>]*)?>/gi;
  return rawLines.map((line) => {
    const prefix = openTags.join('');
    tagPattern.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = tagPattern.exec(line)) !== null) {
      const token = match[0];
      if (token.startsWith('</')) {
        openTags.pop();
      } else {
        openTags.push(token);
      }
    }
    const suffix = '</span>'.repeat(openTags.length);
    return prefix + line + suffix;
  });
}

function ArtifactCodeView({
  content,
  language,
  startLine,
  endLine,
  artifactKey,
}: {
  content: string;
  language?: string;
  startLine?: number;
  endLine?: number;
  artifactKey: string;
}) {
  const [engine, setEngine] = useState<HLJSApi>();
  const containerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!language || engine) return;
    let active = true;
    void import('highlight.js/lib/common')
      .then(({ default: hljs }) => {
        if (active) setEngine(hljs);
      })
      .catch(() => {
        /* Plain code remains readable if syntax highlighter fails to load. */
      });
    return () => {
      active = false;
    };
  }, [language, engine]);

  const normalized = useMemo(() => content.replace(/\r\n/g, '\n'), [content]);
  const plainLines = useMemo(() => normalized.split('\n'), [normalized]);

  const highlightedLines = useMemo(() => {
    if (!engine) return undefined;
    const resolved = resolveHljsLanguage(engine, language);
    if (!resolved) return undefined;
    try {
      // highlight.js escapes all source characters before emitting its own <span> tokens.
      const html = engine.highlight(normalized, { language: resolved, ignoreIllegals: true }).value;
      return splitHighlightedHtmlByLine(html);
    } catch {
      return undefined;
    }
  }, [engine, language, normalized]);

  const highlightStart = startLine && startLine >= 1 ? startLine : undefined;
  const highlightEnd =
    highlightStart !== undefined
      ? Math.max(highlightStart, endLine && endLine >= 1 ? endLine : highlightStart)
      : undefined;

  useEffect(() => {
    if (!highlightStart || !containerRef.current) return;
    const target = containerRef.current.querySelector<HTMLElement>(
      `[data-line="${highlightStart}"]`,
    );
    if (!target) return;
    const raf = requestAnimationFrame(() => {
      target.scrollIntoView({ behavior: 'smooth', block: 'center' });
    });
    return () => cancelAnimationFrame(raf);
  }, [highlightStart, highlightEnd, artifactKey, plainLines.length]);

  return (
    <div
      ref={containerRef}
      className="pier-artifact-code"
      data-testid="artifact-code-view"
      data-language={language || 'text'}
    >
      <div className="pier-code-lines" role="region" aria-label={language || 'code'}>
        {plainLines.map((line, idx) => {
          const lineNo = idx + 1;
          const isHighlighted =
            highlightStart !== undefined &&
            highlightEnd !== undefined &&
            lineNo >= highlightStart &&
            lineNo <= highlightEnd;
          const htmlLine = highlightedLines?.[idx];
          return (
            <div
              key={lineNo}
              className={'pier-code-line' + (isHighlighted ? ' is-highlighted' : '')}
              data-line={lineNo}
              data-highlighted={isHighlighted ? 'true' : undefined}
            >
              <span className="pier-code-ln" aria-hidden="true">
                {lineNo}
              </span>
              {htmlLine !== undefined ? (
                <code
                  className="pier-code-text hljs"
                  dangerouslySetInnerHTML={{ __html: htmlLine || ' ' }}
                />
              ) : (
                <code className="pier-code-text">{line || ' '}</code>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

function ArtifactImageView({
  dataBase64,
  mimeType,
  name,
  locale,
}: {
  dataBase64: string;
  mimeType: string;
  name: string;
  locale: 'zh' | 'en';
}) {
  const [objectUrl, setObjectUrl] = useState<string>('');
  const [decodeFailed, setDecodeFailed] = useState(false);

  useEffect(() => {
    setDecodeFailed(false);
    try {
      const binary = atob(dataBase64);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) {
        bytes[i] = binary.charCodeAt(i);
      }
      const blob = new Blob([bytes], { type: mimeType || 'image/png' });
      const url = URL.createObjectURL(blob);
      setObjectUrl(url);
      return () => URL.revokeObjectURL(url);
    } catch {
      setDecodeFailed(true);
      setObjectUrl('');
    }
  }, [dataBase64, mimeType]);

  if (decodeFailed) {
    return (
      <div className="pier-artifact-state" role="alert">
        <p>{locale === 'en' ? 'Failed to decode image data.' : '图片数据解码失败。'}</p>
      </div>
    );
  }
  if (!objectUrl) return null;

  return (
    <div className="pier-artifact-image-stage" data-testid="artifact-image-preview">
      <ImageViewport src={objectUrl} mime={mimeType} name={name} page={() => {}} close={() => {}} />
    </div>
  );
}

function ArtifactHtmlView({
  html,
  title,
  sandboxUrl,
}: {
  html: string;
  title: string;
  sandboxUrl?: string;
}) {
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const deliveredRef = useRef(false);

  const deliver = () => {
    const win = iframeRef.current?.contentWindow;
    if (!win || deliveredRef.current) return;
    deliveredRef.current = true;
    win.postMessage({ type: 'pier:artifact-html', html }, '*');
  };

  useEffect(() => {
    deliveredRef.current = false;
    if (!sandboxUrl) return;
    const onMessage = (event: MessageEvent) => {
      if (
        event.source === iframeRef.current?.contentWindow &&
        event.data &&
        typeof event.data === 'object' &&
        (event.data as { type?: unknown }).type === 'pier:artifact-sandbox-ready'
      ) {
        deliver();
      }
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [html, sandboxUrl]);

  return (
    <div className="pier-artifact-html-stage" data-testid="artifact-html-preview">
      {sandboxUrl ? (
        <iframe
          ref={iframeRef}
          className="pier-artifact-iframe"
          data-testid="artifact-html-iframe"
          title={title}
          sandbox="allow-scripts"
          src={sandboxUrl}
          referrerPolicy="no-referrer"
          onLoad={deliver}
        />
      ) : (
        <iframe
          className="pier-artifact-iframe"
          data-testid="artifact-html-iframe"
          title={title}
          sandbox="allow-scripts"
          srcDoc={html}
          referrerPolicy="no-referrer"
        />
      )}
    </div>
  );
}

export function PierArtifactPreview({
  client,
  sessionId,
  path,
  name,
  startLine,
  endLine,
  locale = 'zh',
  theme,
  refreshKey = 0,
  viewMode: controlledViewMode,
  onViewModeChange,
  onArtifactLoaded,
  showToolbar = true,
  htmlSandboxUrl,
  onOpenFile,
  className,
}: PierArtifactPreviewProps) {
  const isEn = locale === 'en';
  const [internalMode, setInternalMode] = useState<ArtifactViewMode>('preview');
  const [localRefresh, setLocalRefresh] = useState(0);
  const [copied, setCopied] = useState(false);
  const [state, setState] = useState<
    | { status: 'loading' }
    | { status: 'ready'; artifact: SessionArtifact }
    | { status: 'error'; error: unknown }
  >({ status: 'loading' });

  const onLoadedRef = useRef(onArtifactLoaded);
  onLoadedRef.current = onArtifactLoaded;

  const activeMode = controlledViewMode ?? internalMode;
  const setMode = (next: ArtifactViewMode) => {
    if (controlledViewMode === undefined) setInternalMode(next);
    onViewModeChange?.(next);
  };

  useEffect(() => {
    const controller = new AbortController();
    setState({ status: 'loading' });
    void client
      .readArtifact(sessionId, path, { signal: controller.signal })
      .then((artifact) => {
        if (controller.signal.aborted) return;
        setState({ status: 'ready', artifact });
        onLoadedRef.current?.(artifact);
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        setState({ status: 'error', error });
      });
    return () => controller.abort();
  }, [client, sessionId, path, refreshKey, localRefresh]);

  const artifact = state.status === 'ready' ? state.artifact : undefined;
  const supportsModeToggle = artifact?.kind === 'html' || artifact?.kind === 'markdown';
  const displayPath = (artifact?.path ?? path) + formatLineSuffix(startLine, endLine);
  const displayName = artifact?.name ?? name ?? path.split('/').filter(Boolean).at(-1) ?? path;

  const handleCopyPath = async () => {
    try {
      await navigator.clipboard?.writeText(artifact?.path ?? path);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      /* Clipboard may be unavailable in insecure contexts. */
    }
  };

  return (
    <div
      className={'pier-artifact-preview' + (className ? ' ' + className : '')}
      data-pier-ui=""
      data-pier-theme={theme}
      data-testid="pier-artifact-preview"
      data-artifact-kind={artifact?.kind}
    >
      {showToolbar && (
        <div className="pier-artifact-toolbar">
          <span className="pier-artifact-path" title={displayPath}>
            {displayPath}
          </span>
          <div className="pier-artifact-toolbar-actions">
            {supportsModeToggle && (
              <div
                className="pier-sp-seg"
                role="group"
                aria-label={isEn ? 'View mode' : '视图模式'}
              >
                <button
                  type="button"
                  className={activeMode === 'preview' ? 'is-active' : undefined}
                  aria-pressed={activeMode === 'preview'}
                  onClick={() => setMode('preview')}
                >
                  {isEn ? 'Preview' : '预览'}
                </button>
                <button
                  type="button"
                  className={activeMode === 'source' ? 'is-active' : undefined}
                  aria-pressed={activeMode === 'source'}
                  onClick={() => setMode('source')}
                >
                  {isEn ? 'Source' : '源码'}
                </button>
              </div>
            )}
            <button
              type="button"
              className="pier-sp-action-btn"
              title={isEn ? 'Refresh' : '刷新'}
              aria-label={isEn ? 'Refresh artifact' : '刷新产物'}
              onClick={() => setLocalRefresh((n) => n + 1)}
            >
              ↻
            </button>
            <button
              type="button"
              className="pier-sp-action-btn"
              title={isEn ? 'Copy path' : '复制路径'}
              aria-label={isEn ? 'Copy path' : '复制路径'}
              onClick={() => void handleCopyPath()}
            >
              {copied ? (isEn ? 'Copied' : '已复制') : isEn ? 'Copy' : '复制'}
            </button>
          </div>
        </div>
      )}

      <div className="pier-artifact-body">
        {state.status === 'loading' && (
          <div className="pier-artifact-state" role="status" data-testid="artifact-loading">
            <span className="pier-artifact-spinner" aria-hidden="true" />
            <span>{isEn ? `Loading ${displayName}…` : `正在读取 ${displayName}…`}</span>
          </div>
        )}

        {state.status === 'error' &&
          (() => {
            const info = describeArtifactError(state.error, locale);
            return (
              <div
                className="pier-artifact-error"
                role="alert"
                data-testid="artifact-error"
                data-error-status={info.status}
                data-error-code={info.code}
              >
                <div className="pier-artifact-error-card">
                  <div className="pier-artifact-error-head">
                    <svg
                      aria-hidden="true"
                      width="18"
                      height="18"
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="1.9"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    >
                      {info.status === 403 ? (
                        <path d="M12 3 5 6v5c0 4.5 2.8 7.8 7 10 4.2-2.2 7-5.5 7-10V6l-7-3Z" />
                      ) : (
                        <>
                          <path d="M12 9v4M12 17h.01" />
                          <path d="M10.3 3.9 2.6 17.3A2 2 0 0 0 4.3 20h15.4a2 2 0 0 0 1.7-2.7L13.7 3.9a2 2 0 0 0-3.4 0Z" />
                        </>
                      )}
                    </svg>
                    <strong>{info.title}</strong>
                    {(info.status || info.code) && (
                      <span className="pier-artifact-error-badge">
                        {[info.status, info.code].filter(Boolean).join(' · ')}
                      </span>
                    )}
                  </div>
                  <p>{info.detail}</p>
                  <code className="pier-artifact-error-path">{path}</code>
                  {info.retryable && (
                    <div className="pier-artifact-error-actions">
                      <button
                        type="button"
                        className="pier-sp-action-btn"
                        onClick={() => setLocalRefresh((n) => n + 1)}
                      >
                        {isEn ? 'Retry' : '重试'}
                      </button>
                    </div>
                  )}
                </div>
              </div>
            );
          })()}

        {state.status === 'ready' &&
          artifact &&
          (artifact.kind === 'html' ? (
            activeMode === 'source' ? (
              <ArtifactCodeView
                content={artifact.content ?? ''}
                language="html"
                startLine={startLine}
                endLine={endLine}
                artifactKey={`${sessionId}:${artifact.path}:source:${refreshKey}:${localRefresh}`}
              />
            ) : (
              <ArtifactHtmlView
                key={`${sessionId}:${artifact.path}:${refreshKey}:${localRefresh}`}
                html={artifact.content ?? ''}
                title={artifact.name}
                sandboxUrl={htmlSandboxUrl}
              />
            )
          ) : artifact.kind === 'markdown' ? (
            activeMode === 'source' ? (
              <ArtifactCodeView
                content={artifact.content ?? ''}
                language="markdown"
                startLine={startLine}
                endLine={endLine}
                artifactKey={`${sessionId}:${artifact.path}:source:${refreshKey}:${localRefresh}`}
              />
            ) : (
              <div className="pier-artifact-md-stage" data-testid="artifact-markdown-preview">
                <RichText text={artifact.content ?? ''} onOpenFile={onOpenFile} />
              </div>
            )
          ) : artifact.kind === 'image' ? (
            <ArtifactImageView
              dataBase64={artifact.dataBase64 ?? ''}
              mimeType={artifact.mimeType}
              name={artifact.name}
              locale={locale}
            />
          ) : (
            <ArtifactCodeView
              content={artifact.content ?? ''}
              language={artifact.language}
              startLine={startLine}
              endLine={endLine}
              artifactKey={`${sessionId}:${artifact.path}:${refreshKey}:${localRefresh}`}
            />
          ))}
      </div>
    </div>
  );
}
