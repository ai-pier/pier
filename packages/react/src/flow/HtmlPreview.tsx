import { createContext, useContext, useEffect, useRef, useState } from 'react';
import { composeCardReply, useCardHost } from './CardHost.tsx';
import { openTarget } from './rich-content/action.ts';
import { HIDDEN_GRACE_MS } from './rich-content/html-runtime/limits.ts';
import { cardHeight, frameHeight } from './rich-content/html-runtime/height.ts';
import type { RuntimeState, RunningCard } from './rich-content/html-runtime/host.ts';

export const HtmlRuntimeAssets = createContext<string | undefined>(undefined);

interface PreviewProps {
  html: string;
  title?: string;
  height?: number;
  /** Only a keyed Persona HTML component can request a host action. Standalone visualizations have no bridge. */
  componentKey?: string;
  viewId?: string;
  page?: string;
  htmlRuntimeAssets?: string;
}
interface Confirmation {
  kind: 'reply' | 'open';
  value: string;
  resolve: (ok: boolean) => void;
}
const stopReason = {
  time: '已达到运行时限',
  memory: '已达到内存上限',
  size: '页面超过显示上限',
  crash: '页面运行环境不可用',
  user: '预览已停止',
};

function Preview({
  html,
  title = 'HTML 原型',
  height,
  componentKey,
  viewId,
  page = '',
  htmlRuntimeAssets,
}: PreviewProps) {
  const frame = useRef<HTMLIFrameElement>(null);
  const host = useCardHost();
  const inheritedAssets = useContext(HtmlRuntimeAssets);
  const assetBase = htmlRuntimeAssets ?? inheritedAssets;
  const latest = useRef(host);
  latest.current = host;
  const [run, setRun] = useState(false);
  const [state, setState] = useState<RuntimeState | { kind: 'idle' }>({ kind: 'idle' });
  const [pixels, setPixels] = useState(cardHeight(height));
  const [question, setQuestion] = useState<Confirmation>();
  const [error, setError] = useState('');
  const pending = useRef<Confirmation | undefined>(undefined);
  useEffect(() => {
    const el = frame.current;
    if (!run || !el) return;
    if (new TextEncoder().encode(html).length > 1 << 20) {
      setState({ kind: 'stopped', reason: 'size' });
      setRun(false);
      return;
    }
    let live = true,
      prompts = 0,
      refusedUntil = 0;
    let hidden: ReturnType<typeof setTimeout> | undefined;
    const visibility = new IntersectionObserver(([entry]) => {
      clearTimeout(hidden);
      if (!entry.isIntersecting) hidden = setTimeout(() => stop('user'), HIDDEN_GRACE_MS);
    });
    visibility.observe(el);
    let card: RunningCard | undefined;
    type Runtime = typeof import('./rich-content/html-runtime/host.ts');
    let release: Runtime['releaseSlot'] | undefined;
    let slot: ReturnType<Runtime['claimSlot']>;
    function stop(reason: Extract<RuntimeState, { kind: 'stopped' }>['reason']) {
      if (!live) return;
      setState({ kind: 'stopped', reason });
      setRun(false);
    }
    void import('./rich-content/html-runtime/host.ts')
      .then((runtime) => {
        if (!live) return;
        slot = runtime.claimSlot(() => stop('user'), true);
        release = runtime.releaseSlot;
        if (!slot) {
          stop('size');
          return;
        }
        card = runtime.runCard({
          assetBase,
          frame: el,
          html,
          info: {
            width: Math.max(0, el.clientWidth - 20),
            height: cardHeight(height),
            dpr: devicePixelRatio,
            lang: navigator.language,
            dark:
              document.documentElement.dataset.theme === 'dark' ||
              (document.documentElement.dataset.theme !== 'light' &&
                matchMedia('(prefers-color-scheme: dark)').matches),
          },
          onState(next) {
            if (!live) return;
            if (next.kind === 'stopped') stop(next.reason);
            else setState(next);
          },
          onError(message) {
            if (live) setError(message.slice(0, 1000));
          },
          onHeight(n) {
            if (live) setPixels(frameHeight(n, cardHeight(height)));
          },
          async onBridge(kind, value) {
            if (
              !live ||
              !componentKey ||
              !viewId ||
              pending.current ||
              Date.now() < refusedUntil ||
              prompts >= 3 ||
              typeof value !== 'string' ||
              !value.trim() ||
              [...value].length > 2000
            )
              return false;
            const { onReply: reply, onOpen: open, canOpen } = latest.current;
            const target = kind === 'open' ? openTarget(value) : undefined;
            if (
              kind === 'reply'
                ? !reply
                : kind !== 'open' || !open || !target || (canOpen && !canOpen(target))
            )
              return false;
            prompts++;
            const ok = await new Promise<boolean>((resolve) => {
              const ask = { kind, value, resolve };
              pending.current = ask;
              setQuestion(ask);
            });
            if (!ok) refusedUntil = Date.now() + 10_000;
            if (!live || !ok) return false;
            try {
              if (kind === 'reply') {
                const confirmed = latest.current.onReply;
                if (!confirmed) return false;
                await confirmed(
                  composeCardReply(
                    { text: value, viewId, actionId: componentKey, page, values: {} },
                    {},
                    true,
                  ),
                );
              } else {
                const target = openTarget(value);
                const confirmed = latest.current;
                if (
                  !confirmed.onOpen ||
                  !target ||
                  (confirmed.canOpen && !confirmed.canOpen(target))
                )
                  return false;
                await confirmed.onOpen(target);
              }
              return true;
            } catch (e) {
              if (live) setError(e instanceof Error ? e.message : '操作未完成');
              return false;
            }
          },
        });
      })
      .catch(() => stop('crash'));
    return () => {
      live = false;
      visibility.disconnect();
      clearTimeout(hidden);
      pending.current?.resolve(false);
      pending.current = undefined;
      setQuestion(undefined);
      card?.stop();
      release?.(slot);
    };
  }, [run, html, height, componentKey, viewId, page, assetBase]);
  const answer = (ok: boolean) => {
    const ask = pending.current;
    if (!ask) return;
    pending.current = undefined;
    setQuestion(undefined);
    ask.resolve(ok);
  };
  return (
    <section className="flow-html" data-testid="html-preview">
      <header>
        <strong>{title}</strong>
        <button
          type="button"
          onClick={() => {
            setError('');
            if (run) setState({ kind: 'stopped', reason: 'user' });
            setRun(!run);
          }}
        >
          {typeof document !== 'undefined' &&
          document.documentElement.lang.toLowerCase().startsWith('en')
            ? run
              ? 'Stop Preview'
              : 'Run Preview'
            : run
              ? '停止预览'
              : '运行预览'}
        </button>
      </header>
      {run && (
        <iframe
          title={title}
          sandbox="allow-scripts"
          referrerPolicy="no-referrer"
          ref={frame}
          style={{ height: pixels }}
        />
      )}
      {state.kind === 'stopped' && <small role="status">{stopReason[state.reason]}</small>}
      {error && <p role="alert">{error}</p>}
      {question && (
        <div className="flow-confirm" role="group" aria-label="确认卡片操作">
          <strong>{question.kind === 'reply' ? '发送到这段会话？' : '打开此目标？'}</strong>
          <pre>{question.value}</pre>
          <button type="button" onClick={() => answer(true)}>
            确认
          </button>
          <button type="button" onClick={() => answer(false)}>
            取消
          </button>
        </div>
      )}
      {componentKey && !host.onReply && !host.onOpen && (
        <small>只读预览，宿主未连接卡片操作。</small>
      )}
    </section>
  );
}
export function HtmlPreview(props: PreviewProps) {
  return <Preview key={props.html} {...props} />;
}
