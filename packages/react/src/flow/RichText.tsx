import {
  createContext,
  lazy,
  Suspense,
  isValidElement,
  memo,
  useContext,
  useMemo,
  useState,
  type ReactNode,
} from 'react';
import Markdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { normalizeMath, hasMath } from './rich-content/math.ts';
import { HighlightedCode } from './HighlightedCode.tsx';
import { assistantBlocks } from './rich-content/blocks.ts';
import { splitChunks } from './rich-content/chunks.ts';
import { repairStreamingMarkdown } from './rich-content/repair.ts';
import { useThrottledText } from './rich-content/throttle.ts';
import { HtmlPreview } from './HtmlPreview.tsx';
import { CompatibleCard } from './Cards.tsx';
import { Diagram } from './Diagram.tsx';
import { webLink } from './view-data.ts';

const blockScope = createContext<{ offset: number; ids: ReadonlyMap<number, string> }>({
  offset: 0,
  ids: new Map(),
});
const pending = createContext(false);
const remarkPlugins = [remarkGfm];
const MathMarkdown = lazy(() => import('./MathMarkdown.tsx'));

function Code({ code, language }: { code: string; language: string }) {
  const [notice, setNotice] = useState('');
  const growing = useContext(pending);
  return (
    <div className="flow-code">
      <div>
        <span>{language || '代码'}</span>
        <button
          type="button"
          onClick={async () => {
            try {
              await navigator.clipboard.writeText(code);
              setNotice('已复制');
            } catch {
              setNotice('无法访问剪贴板');
            }
          }}
        >
          复制代码
        </button>
        <small role="status">{notice}</small>
      </div>
      <pre>
        <HighlightedCode language={language} code={code} settled={!growing} />
      </pre>
    </div>
  );
}

function Fence({
  children,
  node,
}: {
  children?: ReactNode;
  node?: { position?: { start: { offset?: number } } };
}) {
  const { offset, ids } = useContext(blockScope);
  const growing = useContext(pending);
  if (
    !isValidElement<{ children?: unknown; className?: string }>(children) ||
    typeof children.props.children !== 'string'
  )
    return <pre>{children}</pre>;
  const code = children.props.children.replace(/\n$/, '');
  const language =
    children.props.className?.match(/(?:^|\s)language-([^\s]+)/)?.[1]?.toLowerCase() || '';
  if (!growing && ['html', 'visualization', 'visualize'].includes(language))
    return (
      <>
        <HtmlPreview html={code} title={language === 'html' ? 'HTML 原型' : '可视化'} />
        <details>
          <summary>查看源码</summary>
          <Code code={code} language={language} />
        </details>
      </>
    );
  if (language === 'mermaid' && !growing) return <Diagram code={code} />;
  if (language === 'persona-view' || language === 'persona-card')
    return (
      <CompatibleCard
        source={code}
        language={language}
        viewId={ids.get(offset + (node?.position?.start.offset ?? 0))}
      />
    );
  return <Code code={code} language={language} />;
}

const components: Components = {
  pre: Fence,
  img: ({ alt, src }) => (
    <span className="flow-recorded-image">
      {webLink(src) ? (
        <a href={webLink(src)} target="_blank" rel="noopener noreferrer">
          查看图片{alt ? ' · ' + alt : ''}
        </a>
      ) : (
        '［图片' + (alt ? ' · ' + alt : '') + '］'
      )}
    </span>
  ),
  a: ({ href, children }) =>
    webLink(href) ? (
      <a href={webLink(href)} target="_blank" rel="noopener noreferrer">
        {children}
      </a>
    ) : (
      <span>{children}</span>
    ),
  input: ({ checked }) => <input type="checkbox" checked={!!checked} disabled />,
};

const Chunk = memo(function Chunk({ content, growing }: { content: string; growing: boolean }) {
  const source = growing ? repairStreamingMarkdown(content) : content;
  const text =
    source.includes('$') || source.includes('\\(') || source.includes('\\[')
      ? normalizeMath(source)
      : source;
  const plain = (
    <Markdown components={components} remarkPlugins={remarkPlugins}>
      {text}
    </Markdown>
  );
  return (
    <pending.Provider value={growing}>
      {hasMath(text) ? (
        <Suspense fallback={plain}>
          <MathMarkdown source={text} components={components} />
        </Suspense>
      ) : (
        plain
      )}
    </pending.Provider>
  );
});

export const RichText = memo(function RichText({
  text,
  active = false,
  messageId,
}: {
  messageId?: string;
  text: string;
  active?: boolean;
}) {
  const visible = useThrottledText(text, active);
  const chunks = useMemo(() => splitChunks(visible), [visible]);
  const ids = useMemo(
    () =>
      new Map(
        messageId && visible.includes('persona-view')
          ? assistantBlocks(visible)
              .filter((b) => b.complete && b.language === 'persona-view')
              .map((b) => [b.start, `${messageId}/${b.index}`])
          : [],
      ),
    [visible, messageId],
  );
  return (
    <div className="markdown">
      {chunks.map((chunk, index) => (
        <blockScope.Provider key={chunk.start} value={{ offset: chunk.start, ids }}>
          <Chunk content={chunk.content} growing={active && index === chunks.length - 1} />
        </blockScope.Provider>
      ))}
    </div>
  );
});
