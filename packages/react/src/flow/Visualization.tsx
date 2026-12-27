import { useContext, useEffect, useMemo, useRef, useState } from 'react';
import { HtmlRuntimeAssets } from './HtmlPreview.tsx';
import { FRAME_MIN, frameHeight, HEIGHT_MAX } from './rich-content/html-runtime/height.ts';
import { HIDDEN_GRACE_MS } from './rich-content/html-runtime/limits.ts';
import type { RunningCard } from './rich-content/html-runtime/host.ts';

export interface PierHtmlLoader {
  html(sessionId: string, htmlKey: string, options?: { signal?: AbortSignal }): Promise<string>;
}
interface Props {
  client?: Partial<PierHtmlLoader>;
  sessionId: string;
  htmlKey: string;
  mode: 'regular' | 'wide';
  title: string;
}

function isHostDarkTheme(): boolean {
  const theme = document.documentElement.dataset.theme;
  if (theme === 'dark') return true;
  if (theme === 'light') return false;
  return matchMedia('(prefers-color-scheme: dark)').matches;
}

function NativeVisualization({ client, sessionId, htmlKey, mode, title }: Props) {
  const box = useRef<HTMLDivElement>(null);
  const frame = useRef<HTMLIFrameElement>(null);
  const [visible, setVisible] = useState(false);
  const [pixels, setPixels] = useState(FRAME_MIN);
  const [phase, setPhase] = useState<'waiting' | 'loading' | 'running'>('waiting');
  const [error, setError] = useState('');
  const assetBase = useContext(HtmlRuntimeAssets);
  const available = !!client?.html;
  const source = useMemo(() => {
    let controller: AbortController | undefined;
    let bytes: Promise<string> | undefined;
    return {
      read() {
        if (!client?.html) throw new Error('当前宿主未连接可视化资源。');
        if (!bytes) {
          controller = new AbortController();
          bytes = client.html(sessionId, htmlKey, { signal: controller.signal });
        }
        return bytes;
      },
      reset() {
        controller?.abort();
        bytes = undefined;
      },
    };
  }, [client, sessionId, htmlKey]);
  useEffect(() => () => source.reset(), [source]);
  useEffect(() => {
    let hide: ReturnType<typeof setTimeout> | undefined;
    const observer = new IntersectionObserver(([entry]) => {
      clearTimeout(hide);
      if (entry.isIntersecting) setVisible(true);
      else hide = setTimeout(() => setVisible(false), HIDDEN_GRACE_MS);
    });
    if (box.current) observer.observe(box.current);
    return () => {
      observer.disconnect();
      clearTimeout(hide);
    };
  }, []);
  useEffect(() => {
    const el = frame.current;
    if (!visible || !available || error || !el) return;
    let disposed = false;
    let release: (() => void) | undefined;
    void import('./rich-content/html-runtime/host.ts')
      .then((runtime) => {
        if (disposed) return;
        release = runtime.visibleSlot(() => {
          let live = true;
          let card: RunningCard | undefined;
          let themeObserver: MutationObserver | undefined;
          setPhase('loading');
          void source
            .read()
            .then((html) => {
              if (!live) return;
              card = runtime.runCard({
                assetBase,
                frame: el,
                html,
                info: {
                  width: Math.max(0, el.clientWidth - 20),
                  height: HEIGHT_MAX,
                  dpr: window.devicePixelRatio,
                  lang: navigator.language,
                  dark: isHostDarkTheme(),
                },
                onBridge: async () => false,
                onState(state) {
                  if (!live) return;
                  if (state.kind === 'running') setPhase('running');
                  if (state.kind === 'stopped')
                    setError('可视化运行已停止（' + state.reason + '）');
                },
                onHeight(h) {
                  if (live) setPixels(frameHeight(h, HEIGHT_MAX));
                },
                onError(message) {
                  if (live) setError(message.slice(0, 1000) || '可视化运行失败');
                },
              });
              themeObserver = new MutationObserver(() => {
                card?.setTheme?.(isHostDarkTheme());
              });
              themeObserver.observe(document.documentElement, {
                attributes: true,
                attributeFilter: ['data-theme'],
              });
            })
            .catch((e: unknown) => {
              if (live) setError(e instanceof Error ? e.message : '无法读取可视化');
            });
          return () => {
            live = false;
            themeObserver?.disconnect();
            card?.stop();
            el.removeAttribute('src');
            setPhase('waiting');
          };
        });
      })
      .catch(() => {
        if (!disposed) setError('无法加载可视化运行环境');
      });
    return () => {
      disposed = true;
      release?.();
    };
  }, [visible, source, available, error, assetBase]);
  return (
    <div
      ref={box}
      className="flow-visualization flow-html"
      data-mode={mode}
      data-state={!available || error ? 'failed' : visible ? phase : 'idle'}
    >
      <header>
        <strong>{title || '可视化'}</strong>
      </header>
      {!available || error ? (
        <div role="status">
          <p>{error || '当前宿主未连接可视化资源。'}</p>
          {error && (
            <button
              type="button"
              onClick={() => {
                source.reset();
                setError('');
              }}
            >
              重新运行
            </button>
          )}
        </div>
      ) : (
        <div style={{ height: pixels }}>
          {visible && (
            <iframe
              title={title || '可视化'}
              sandbox="allow-scripts"
              referrerPolicy="no-referrer"
              ref={frame}
              style={{ height: pixels, visibility: phase === 'running' ? 'visible' : 'hidden' }}
            />
          )}
        </div>
      )}
    </div>
  );
}
export function Visualization(props: Props) {
  return <NativeVisualization key={props.sessionId + ':' + props.htmlKey} {...props} />;
}
