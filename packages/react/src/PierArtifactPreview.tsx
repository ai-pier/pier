import { useEffect, useMemo, useRef, useState } from 'react';
import type { SessionArtifact } from '@ai-pier/core';
import { ArtifactCodeView } from './ArtifactCodeView.tsx';
import { ArtifactDirectoryView } from './ArtifactDirectoryView.tsx';
import { ImageLightbox } from './ImageLightbox.tsx';
import { ImageViewport } from './ImageViewport.tsx';
import { ArtifactPdfView } from './ArtifactPdfView.tsx';
import { describeArtifactError } from './artifact-error.ts';
import {
  ArtifactImagePreviewContext,
  type ArtifactImagePreviewScope,
} from './flow/InlineArtifactImage.tsx';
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
  /** Handle nested `file://` links inside Markdown previews or directory file entries. */
  onOpenFile?: (ref: FileLinkRef) => void;
  /** Navigate the current preview tab in-place (e.g. drilling into subdirectories or going up). */
  onNavigatePath?: (path: string, name: string) => void;
  /** Optional persisted sandbox roots (e.g. from SidePaneEntry) to preserve deep breadcrumbs across tab switches. */
  knownRoots?: readonly string[];
  className?: string;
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
  const [lightboxOpen, setLightboxOpen] = useState(false);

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
      <div className="pier-artifact-image-bar">
        <button
          type="button"
          className="pier-sp-action-btn"
          data-testid="artifact-image-lightbox-open"
          onClick={() => setLightboxOpen(true)}
        >
          {locale === 'en' ? 'Fullscreen lightbox' : '灯箱全屏查看'}
        </button>
      </div>
      <ImageViewport
        src={objectUrl}
        mime={mimeType}
        name={name}
        locale={locale}
        page={() => {}}
        close={() => {}}
      />
      <ImageLightbox
        images={[{ key: name, src: objectUrl, name, mime: mimeType }]}
        index={lightboxOpen ? 0 : null}
        onClose={() => setLightboxOpen(false)}
        locale={locale}
      />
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
  onNavigatePath,
  knownRoots: persistedRoots,
  className,
}: PierArtifactPreviewProps) {
  const isEn = locale === 'en';
  const [internalMode, setInternalMode] = useState<ArtifactViewMode>('preview');
  const [internalPath, setInternalPath] = useState<string | undefined>(undefined);
  const [internalRoots, setInternalRoots] = useState<string[]>([]);
  const [localRefresh, setLocalRefresh] = useState(0);
  const [copied, setCopied] = useState(false);
  const [state, setState] = useState<
    | { status: 'loading' }
    | { status: 'ready'; artifact: SessionArtifact }
    | { status: 'error'; error: unknown }
  >({ status: 'loading' });

  const onLoadedRef = useRef(onArtifactLoaded);
  onLoadedRef.current = onArtifactLoaded;
  const loadedRef = useRef<{
    sessionId: string;
    requestedPath: string;
    canonicalPath: string;
    refreshKey: number;
    localRefresh: number;
  } | null>(null);

  useEffect(() => {
    setInternalPath(undefined);
  }, [sessionId, path]);

  useEffect(() => {
    setInternalRoots([]);
  }, [sessionId]);

  const activePath = internalPath ?? path;
  const activeMode = controlledViewMode ?? internalMode;
  const setMode = (next: ArtifactViewMode) => {
    if (controlledViewMode === undefined) setInternalMode(next);
    onViewModeChange?.(next);
  };

  useEffect(() => {
    const prev = loadedRef.current;
    if (
      prev &&
      prev.sessionId === sessionId &&
      prev.refreshKey === refreshKey &&
      prev.localRefresh === localRefresh &&
      (prev.requestedPath === activePath || prev.canonicalPath === activePath)
    ) {
      return;
    }

    const controller = new AbortController();
    setState({ status: 'loading' });
    void client
      .readArtifact(sessionId, activePath, { signal: controller.signal })
      .then((artifact) => {
        if (controller.signal.aborted) return;
        loadedRef.current = {
          sessionId,
          requestedPath: activePath,
          canonicalPath: artifact.path,
          refreshKey,
          localRefresh,
        };
        setState({ status: 'ready', artifact });
        if (artifact.kind === 'directory' && !artifact.parentPath) {
          setInternalRoots((roots) =>
            roots.includes(artifact.path) ? roots : [...roots, artifact.path],
          );
        }
        onLoadedRef.current?.(artifact);
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        loadedRef.current = null;
        setState({ status: 'error', error });
      });
    return () => controller.abort();
  }, [client, sessionId, activePath, refreshKey, localRefresh]);

  const artifact = state.status === 'ready' ? state.artifact : undefined;
  const artifactBaseDir = useMemo(() => {
    if (artifact?.kind !== 'markdown' || !artifact.path) return undefined;
    const slash = Math.max(artifact.path.lastIndexOf('/'), artifact.path.lastIndexOf('\\'));
    return slash > 0 ? artifact.path.slice(0, slash) : undefined;
  }, [artifact?.kind, artifact?.path]);
  const markdownImagePreviewScope = useMemo<ArtifactImagePreviewScope | undefined>(
    () =>
      onOpenFile
        ? { client, sessionId, locale, ...(artifactBaseDir && { baseDir: artifactBaseDir }) }
        : undefined,
    [client, sessionId, locale, onOpenFile, artifactBaseDir],
  );

  const mergedRoots = useMemo(() => {
    if (!persistedRoots?.length) return internalRoots;
    if (!internalRoots.length) return persistedRoots;
    const set = new Set<string>(persistedRoots);
    for (const root of internalRoots) set.add(root);
    return [...set];
  }, [persistedRoots, internalRoots]);

  const supportsModeToggle = artifact?.kind === 'html' || artifact?.kind === 'markdown';
  const displayPath = (artifact?.path ?? activePath) + formatLineSuffix(startLine, endLine);
  const displayName =
    artifact?.name ?? name ?? activePath.split('/').filter(Boolean).at(-1) ?? activePath;

  const handleCopyPath = async () => {
    try {
      await navigator.clipboard?.writeText(artifact?.path ?? activePath);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      /* Clipboard may be unavailable in insecure contexts. */
    }
  };

  const handleNavigateDirectory = (nextPath: string, nextName: string) => {
    if (onNavigatePath) {
      onNavigatePath(nextPath, nextName);
    } else if (onOpenFile) {
      onOpenFile({ path: nextPath, name: nextName, rawHref: nextPath });
    } else {
      setInternalPath(nextPath);
    }
  };

  const handleOpenEntryFile = (entry: { path: string; name: string }) => {
    if (onOpenFile) {
      onOpenFile({ path: entry.path, name: entry.name, rawHref: entry.path });
    } else if (onNavigatePath) {
      onNavigatePath(entry.path, entry.name);
    } else {
      setInternalPath(entry.path);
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
                  <code className="pier-artifact-error-path">{activePath}</code>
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
          (artifact.kind === 'directory' ? (
            <ArtifactDirectoryView
              artifact={artifact}
              locale={locale}
              knownRoots={mergedRoots}
              onNavigateDirectory={handleNavigateDirectory}
              onOpenEntryFile={handleOpenEntryFile}
            />
          ) : artifact.kind === 'html' ? (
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
                <ArtifactImagePreviewContext.Provider value={markdownImagePreviewScope}>
                  <RichText text={artifact.content ?? ''} onOpenFile={onOpenFile} />
                </ArtifactImagePreviewContext.Provider>
              </div>
            )
          ) : artifact.kind === 'image' ? (
            <ArtifactImageView
              dataBase64={artifact.dataBase64 ?? ''}
              mimeType={artifact.mimeType}
              name={artifact.name}
              locale={locale}
            />
          ) : artifact.kind === 'pdf' ? (
            <ArtifactPdfView
              dataBase64={artifact.dataBase64 ?? ''}
              mimeType={artifact.mimeType}
              name={artifact.name}
              size={artifact.size}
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
