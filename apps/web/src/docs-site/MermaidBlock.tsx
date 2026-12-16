import { useEffect, useId, useMemo, useState, type CSSProperties } from 'react';
import type { UiLocale } from '../i18n.tsx';
import { Icon } from '../Icon.tsx';
import type { ThemeMode } from '../orchestration.ts';
import {
  ExpandIcon,
  MediaLightbox,
  extractSvgViewBox,
  type LightboxMedia,
} from './MediaLightbox.tsx';

type MermaidModule = typeof import('mermaid').default;

let mermaidLoader: Promise<MermaidModule> | undefined;
let renderQueue: Promise<void> = Promise.resolve();
let renderCounter = 0;

function loadMermaid(): Promise<MermaidModule> {
  mermaidLoader ??= import('mermaid').then((mod) => mod.default);
  return mermaidLoader;
}

function getThemeVariables(theme: ThemeMode): Record<string, string | boolean> {
  const fontFamily =
    "'Inter', -apple-system, BlinkMacSystemFont, 'SF Pro Text', 'PingFang SC', 'Segoe UI', sans-serif";
  if (theme === 'dark') {
    return {
      darkMode: true,
      background: 'transparent',
      fontFamily,
      fontSize: '14px',
      primaryColor: '#1f2633',
      primaryTextColor: '#f3f4f6',
      primaryBorderColor: '#52607a',
      secondaryColor: '#1d2738',
      secondaryTextColor: '#e5e7eb',
      secondaryBorderColor: '#60708a',
      tertiaryColor: '#151a24',
      tertiaryTextColor: '#e5e7eb',
      tertiaryBorderColor: '#3f4b5e',
      mainBkg: '#1f2633',
      nodeBorder: '#52607a',
      clusterBkg: '#151a24',
      clusterBorder: '#3f4b5e',
      titleColor: '#f3f4f6',
      lineColor: '#9ca3af',
      textColor: '#f3f4f6',
      edgeLabelBackground: '#191d26',
    };
  }
  return {
    darkMode: false,
    background: 'transparent',
    fontFamily,
    fontSize: '14px',
    primaryColor: '#f3f4f6',
    primaryTextColor: '#111827',
    primaryBorderColor: '#9ca3af',
    secondaryColor: '#eff6ff',
    secondaryTextColor: '#1e3a8a',
    secondaryBorderColor: '#93c5fd',
    tertiaryColor: '#f8fafc',
    tertiaryTextColor: '#111827',
    tertiaryBorderColor: '#cbd5e1',
    mainBkg: '#f3f4f6',
    nodeBorder: '#9ca3af',
    clusterBkg: '#f8fafc',
    clusterBorder: '#cbd5e1',
    titleColor: '#111827',
    lineColor: '#4b5563',
    textColor: '#111827',
    edgeLabelBackground: '#ffffff',
  };
}

async function renderMermaidSvg(
  baseId: string,
  code: string,
  theme: ThemeMode,
): Promise<{ svg: string; naturalWidth: number | null; naturalHeight: number | null }> {
  const mermaid = await loadMermaid();
  const renderId = `${baseId}-${++renderCounter}`;

  let result:
    | { svg: string; naturalWidth: number | null; naturalHeight: number | null }
    | undefined;
  let caught: unknown;

  const task = renderQueue.then(async () => {
    try {
      mermaid.initialize({
        startOnLoad: false,
        securityLevel: 'strict',
        suppressErrorRendering: true,
        theme: 'base',
        themeVariables: getThemeVariables(theme),
        flowchart: {
          htmlLabels: true,
          useMaxWidth: true,
          curve: 'basis',
          padding: 16,
          nodeSpacing: 42,
          rankSpacing: 50,
          wrappingWidth: 320,
          subGraphTitleMargin: { top: 8, bottom: 18 },
        },
        sequence: {
          useMaxWidth: true,
        },
      });
      const rendered = await mermaid.render(renderId, code);
      const viewBox = extractSvgViewBox(rendered.svg);
      result = {
        svg: rendered.svg,
        naturalWidth: viewBox?.width ?? null,
        naturalHeight: viewBox?.height ?? null,
      };
    } catch (err) {
      caught = err;
      document.getElementById(`d${renderId}`)?.remove();
      document.getElementById(renderId)?.remove();
    }
  });

  renderQueue = task.catch(() => {});
  await task;

  if (caught) throw caught;
  if (!result) throw new Error('Empty Mermaid SVG output');
  return result;
}

export function MermaidBlock({
  code,
  theme,
  locale,
}: {
  code: string;
  theme: ThemeMode;
  locale: UiLocale;
}) {
  const rawId = useId();
  const baseId = useMemo(
    () => `docs-mermaid-${rawId.replace(/[^a-zA-Z0-9_-]/g, '') || 'diagram'}`,
    [rawId],
  );
  const [state, setState] = useState<{
    key: string;
    code: string;
    svg?: string;
    naturalWidth?: number | null;
    naturalHeight?: number | null;
    error?: string;
  } | null>(null);
  const [showSource, setShowSource] = useState(false);
  const [copied, setCopied] = useState(false);
  const [lightboxOpen, setLightboxOpen] = useState(false);

  const renderKey = `${theme}:${code}`;

  useEffect(() => {
    setLightboxOpen(false);
  }, [code]);

  useEffect(() => {
    let active = true;
    void renderMermaidSvg(baseId, code, theme)
      .then(({ svg, naturalWidth, naturalHeight }) => {
        if (!active) return;
        setState({ key: renderKey, code, svg, naturalWidth, naturalHeight });
      })
      .catch((err) => {
        if (!active) return;
        const message = err instanceof Error ? err.message : String(err);
        setState({ key: renderKey, code, error: message });
      });
    return () => {
      active = false;
    };
  }, [baseId, code, theme, renderKey]);

  const current = state?.key === renderKey ? state : null;
  const activeSvgState = current?.svg ? current : state?.code === code && state.svg ? state : null;
  const isEn = locale === 'en';
  const diagramLabel = isEn ? 'Mermaid Diagram' : 'Mermaid 流程图';
  const svgContainerStyle = useMemo(() => {
    const w = current?.naturalWidth;
    if (!w) return undefined;
    const style: Record<string, string> = { maxWidth: `${Math.ceil(w)}px` };
    // On narrow mobile viewports (<= 600px), keep wide diagrams legible via card-local scroll.
    if (w > 680) {
      style['--mermaid-mobile-min-w'] = `${Math.min(Math.round(w * 0.62), 560)}px`;
    }
    return style as CSSProperties;
  }, [current?.naturalWidth]);

  const lightboxMedia: LightboxMedia | null = useMemo(() => {
    if (!lightboxOpen || !activeSvgState?.svg) return null;
    return {
      kind: 'svg',
      svg: activeSvgState.svg,
      title: diagramLabel,
      naturalWidth: activeSvgState.naturalWidth ?? null,
      naturalHeight: activeSvgState.naturalHeight ?? null,
    };
  }, [lightboxOpen, activeSvgState, diagramLabel]);

  return (
    <figure className="docs-mermaid-wrap" data-testid="docs-mermaid">
      <div className="docs-code-head docs-mermaid-head" data-locale={locale}>
        <span className="docs-mermaid-label">
          <Icon name="network" size={12} />
          <span className="docs-mermaid-label-text">
            Mermaid
            <span className="docs-mermaid-label-suffix">{isEn ? ' Diagram' : ' 流程图'}</span>
          </span>
        </span>
        <div className="docs-mermaid-actions">
          <button
            type="button"
            className="docs-copy-btn"
            data-testid="docs-mermaid-expand"
            disabled={!activeSvgState?.svg}
            title={isEn ? 'Expand diagram fullscreen' : '全屏放大查看流程图'}
            aria-label={isEn ? 'Expand diagram' : '放大流程图'}
            onClick={() => setLightboxOpen(true)}
          >
            <ExpandIcon size={12} />
            <span>{isEn ? 'Expand' : '放大'}</span>
          </button>
          <button
            type="button"
            className="docs-copy-btn"
            aria-pressed={showSource}
            onClick={() => setShowSource((v) => !v)}
          >
            <Icon name="code" size={12} />
            <span>
              {showSource
                ? isEn
                  ? 'View Diagram'
                  : '查看图表'
                : isEn
                  ? 'View Source'
                  : '查看源码'}
            </span>
          </button>
          <button
            type="button"
            className="docs-copy-btn"
            onClick={() => {
              void navigator.clipboard?.writeText(code).then(() => {
                setCopied(true);
                setTimeout(() => setCopied(false), 1600);
              });
            }}
          >
            <Icon name={copied ? 'check' : 'copy'} size={12} />
            <span>{copied ? (isEn ? 'Copied' : '已复制') : isEn ? 'Copy' : '复制'}</span>
          </button>
        </div>
      </div>

      {showSource ? (
        <pre className="docs-code-pre">
          <code>{code}</code>
        </pre>
      ) : current?.svg ? (
        <div
          className="docs-mermaid-canvas is-zoomable"
          data-testid="docs-mermaid-canvas"
          role="button"
          tabIndex={0}
          title={isEn ? 'Click to expand diagram' : '点击放大查看流程图'}
          aria-label={isEn ? 'Expand Mermaid diagram' : '放大查看 Mermaid 流程图'}
          onClick={() => setLightboxOpen(true)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              setLightboxOpen(true);
            }
          }}
        >
          <div
            className="docs-mermaid-svg"
            style={svgContainerStyle}
            dangerouslySetInnerHTML={{ __html: current.svg }}
          />
        </div>
      ) : current?.error ? (
        <div className="docs-mermaid-fallback">
          <p className="docs-mermaid-error" role="status">
            {isEn
              ? 'Unable to render diagram — showing source below.'
              : '图表渲染失败，已自动降级显示源码。'}
          </p>
          <pre className="docs-code-pre">
            <code>{code}</code>
          </pre>
        </div>
      ) : (
        <div className="docs-mermaid-loading" role="status">
          {isEn ? 'Rendering diagram…' : '正在绘制流程图…'}
        </div>
      )}

      <MediaLightbox
        media={lightboxMedia}
        locale={locale}
        theme={theme}
        onClose={() => setLightboxOpen(false)}
      />
    </figure>
  );
}
