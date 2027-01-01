import { createContext, useContext, useEffect, useRef, useState } from 'react';
import { formatByteSize, type FileLinkRef, type SessionArtifact } from '@ai-pier/core';
import { ImageLightbox } from '../ImageLightbox.tsx';
import { describeArtifactError } from '../artifact-error.ts';
import type { PierLocale } from '../primitives/shared.ts';
import {
  createTimedAbortController,
  decodeObjectUrlWithAbort,
  ImageLoadTimeoutError,
  observeImageVisibility,
} from '../turn-image-visibility.ts';

export interface PierArtifactImageLoader {
  readArtifact(
    sessionId: string,
    filePath: string,
    options?: { signal?: AbortSignal },
  ): Promise<SessionArtifact>;
}

export interface ArtifactImagePreviewScope {
  client: PierArtifactImageLoader;
  sessionId: string;
  locale: PierLocale;
  /** Canonical parent directory of the currently previewed Markdown document, enabling relative image paths. */
  baseDir?: string;
  /** Optional per-image load deadline override in ms (primarily for tests). */
  loadTimeoutMs?: number;
}

export const ArtifactImagePreviewContext = createContext<ArtifactImagePreviewScope | undefined>(
  undefined,
);

const DEFAULT_ARTIFACT_IMAGE_TIMEOUT_MS = 30_000;

const ALLOWED_INLINE_IMAGE_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  'image/bmp',
  'image/avif',
  'image/x-icon',
]);

type InlineImageState =
  | { status: 'loading' }
  | { status: 'ready'; url: string; mime: string; name: string; size: number }
  | {
      status: 'error';
      title: string;
      statusCode?: number;
      code?: string;
      retryable: boolean;
    };

function decodeBase64ToImageBlob(dataBase64: string, mimeType: string): Blob {
  const normalizedMime = mimeType.split(';', 1)[0]?.trim().toLowerCase() ?? '';
  if (!ALLOWED_INLINE_IMAGE_MIMES.has(normalizedMime)) {
    throw new Error('Unsupported image format');
  }
  const binary = atob(dataBase64);
  if (binary.length === 0) {
    throw new Error('Empty image payload');
  }
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new Blob([bytes], { type: normalizedMime });
}

export function InlineArtifactImage({
  file,
  label,
  onOpenFile,
}: {
  file: FileLinkRef;
  label?: string;
  onOpenFile?: (ref: FileLinkRef) => void;
}) {
  const scope = useContext(ArtifactImagePreviewContext);
  const boxRef = useRef<HTMLSpanElement>(null);
  const activeUrlRef = useRef('');
  const [retryNonce, setRetryNonce] = useState(0);
  const [lightboxOpen, setLightboxOpen] = useState(false);
  const [state, setState] = useState<InlineImageState>({ status: 'loading' });

  const client = scope?.client;
  const sessionId = scope?.sessionId ?? '';
  const locale: PierLocale = scope?.locale ?? 'zh';
  const loadTimeoutMs = scope?.loadTimeoutMs ?? DEFAULT_ARTIFACT_IMAGE_TIMEOUT_MS;
  const isEn = locale === 'en';
  const displayLabel = label?.trim() || file.name;

  useEffect(() => {
    if (!client || !sessionId) return;
    const abort = new AbortController();
    let url = '';
    let cleanupVisibility: (() => void) | undefined;
    let activeTimedAbort: ReturnType<typeof createTimedAbortController> | undefined;
    activeUrlRef.current = '';
    setState({ status: 'loading' });

    async function load() {
      const timed = createTimedAbortController(abort.signal, loadTimeoutMs);
      activeTimedAbort = timed;
      try {
        const artifact = await client!.readArtifact(sessionId, file.path, {
          signal: timed.signal,
        });
        if (timed.signal.aborted) {
          if (timed.didTimeout() && !abort.signal.aborted) {
            throw new ImageLoadTimeoutError(loadTimeoutMs);
          }
          return;
        }
        if (artifact.kind !== 'image' || !artifact.dataBase64) {
          throw Object.assign(new Error('目标文件不是有效的栅格图片。'), {
            status: 415,
            code: 'artifact_invalid_image',
          });
        }
        const blob = decodeBase64ToImageBlob(artifact.dataBase64, artifact.mimeType);
        url = URL.createObjectURL(blob);
        await decodeObjectUrlWithAbort(url, timed.signal);
        if (timed.signal.aborted) {
          URL.revokeObjectURL(url);
          url = '';
          if (timed.didTimeout() && !abort.signal.aborted) {
            throw new ImageLoadTimeoutError(loadTimeoutMs);
          }
          return;
        }
        activeUrlRef.current = url;
        setState({
          status: 'ready',
          url,
          mime: artifact.mimeType,
          name: artifact.name || file.name,
          size: artifact.size,
        });
      } catch (error: unknown) {
        if (url) {
          URL.revokeObjectURL(url);
          url = '';
        }
        if (abort.signal.aborted) return;
        if (timed.didTimeout() || error instanceof ImageLoadTimeoutError) {
          setState({
            status: 'error',
            title: isEn ? 'Image preview timed out' : '图片预览加载超时',
            statusCode: 504,
            code: 'image_timeout',
            retryable: true,
          });
          return;
        }
        const info = describeArtifactError(error, locale);
        setState({
          status: 'error',
          title: info.title,
          statusCode: info.status,
          code: info.code,
          retryable: info.retryable,
        });
      } finally {
        timed.dispose();
        if (activeTimedAbort === timed) activeTimedAbort = undefined;
      }
    }

    if (retryNonce > 0) {
      void load();
    } else {
      cleanupVisibility = observeImageVisibility(boxRef.current, () => {
        if (!abort.signal.aborted) void load();
      });
    }

    return () => {
      abort.abort();
      activeTimedAbort?.dispose();
      cleanupVisibility?.();
      activeUrlRef.current = '';
      if (url) {
        URL.revokeObjectURL(url);
        url = '';
      }
    };
  }, [client, sessionId, file.path, file.name, locale, isEn, loadTimeoutMs, retryNonce]);

  if (!scope) return null;

  const readyUrl = state.status === 'ready' && activeUrlRef.current === state.url ? state.url : '';

  return (
    <span
      ref={boxRef}
      className="flow-inline-image-card"
      data-testid="inline-artifact-image"
      data-file-path={file.path}
      data-preview-status={readyUrl ? 'ready' : state.status}
    >
      {readyUrl && state.status === 'ready' ? (
        <>
          <button
            type="button"
            className="flow-inline-image-trigger"
            data-testid="inline-artifact-image-trigger"
            aria-label={(isEn ? 'Open image lightbox: ' : '放大预览图片：') + displayLabel}
            title={isEn ? 'Click to zoom in lightbox' : '点击打开灯箱放大查看'}
            onClick={() => setLightboxOpen(true)}
          >
            <img
              src={readyUrl}
              alt={displayLabel}
              data-testid="inline-artifact-image-img"
              onError={(event) => {
                if (event.currentTarget.getAttribute('src') === activeUrlRef.current) {
                  setState({
                    status: 'error',
                    title: isEn ? 'Image decode failed' : '图片解码失败',
                    statusCode: 415,
                    code: 'artifact_invalid_image',
                    retryable: false,
                  });
                }
              }}
            />
            <span className="flow-inline-image-zoom-badge" aria-hidden="true">
              {isEn ? 'Zoom' : '点击放大'}
            </span>
          </button>
          <span className="flow-inline-image-meta">
            <span className="flow-inline-image-caption" title={state.name}>
              {state.name}
            </span>
            <span className="flow-inline-image-size">{formatByteSize(state.size)}</span>
            {onOpenFile && (
              <button
                type="button"
                className="flow-inline-image-action"
                data-testid="inline-artifact-image-sidepane"
                onClick={() => onOpenFile(file)}
              >
                {isEn ? 'Side pane' : '侧栏查看'}
              </button>
            )}
          </span>
          <ImageLightbox
            images={[
              {
                key: file.path,
                src: readyUrl,
                name: displayLabel,
                mime: state.mime,
              },
            ]}
            index={lightboxOpen ? 0 : null}
            onClose={() => setLightboxOpen(false)}
            locale={locale}
          />
        </>
      ) : state.status === 'error' ? (
        <span
          className="flow-inline-image-error"
          role="status"
          data-testid="inline-artifact-image-error"
          data-error-status={state.statusCode}
          data-error-code={state.code}
        >
          <span className="flow-inline-image-error-text">{state.title}</span>
          {state.retryable && (
            <button
              type="button"
              className="flow-inline-image-retry"
              data-testid="inline-artifact-image-retry"
              onClick={() => setRetryNonce((n) => n + 1)}
            >
              {isEn ? 'Retry' : '重试'}
            </button>
          )}
        </span>
      ) : (
        <span
          className="flow-inline-image-loading"
          role="status"
          data-testid="inline-artifact-image-loading"
        >
          <span className="flow-inline-image-spinner" aria-hidden="true" />
          <span>{isEn ? 'Loading image preview…' : '载入图片预览…'}</span>
        </span>
      )}
    </span>
  );
}
