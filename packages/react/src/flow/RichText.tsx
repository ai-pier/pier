import {
  createContext,
  lazy,
  Suspense,
  isValidElement,
  memo,
  useContext,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import Markdown, { defaultUrlTransform, type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { normalizeMath, hasMath } from './rich-content/math.ts';
import { HighlightedCode } from './HighlightedCode.tsx';
import { assistantBlocks } from './rich-content/blocks.ts';
import {
  detectOpenLongFence,
  splitChunksIncremental,
  type IncrementalChunkState,
} from './rich-content/chunks.ts';
import { repairStreamingMarkdown } from './rich-content/repair.ts';
import { remarkGithubAlerts } from './rich-content/github-alerts.ts';
import { remarkSafeHtml } from './rich-content/safe-html.ts';
import { useThrottledText } from './rich-content/throttle.ts';
import { HtmlPreview } from './HtmlPreview.tsx';
import { CompatibleCard } from './Cards.tsx';
import { Diagram } from './Diagram.tsx';
import { MarkdownBlockquote } from './MarkdownAlert.tsx';
import { MarkdownCarousel } from './MarkdownCarousel.tsx';
import { markdownTableComponents } from './MarkdownTable.tsx';
import { webLink } from './view-data.ts';
import { parseWorkspaceSessionLink, SessionLinkChip, SessionLinkHandler } from './SessionLink.tsx';
import {
  classifyFileLinkIcon,
  findBareFileUriMatches,
  formatLineSuffix,
  isSensitiveArtifactPath,
  parseFileLink,
  type FileLinkIconKind,
  type FileLinkRef,
} from '@ai-pier/core';
import { ArtifactImagePreviewContext, InlineArtifactImage } from './InlineArtifactImage.tsx';

export const FileLinkHandler = createContext<((ref: FileLinkRef) => void) | undefined>(undefined);

const blockScope = createContext<{ offset: number; ids: ReadonlyMap<number, string> }>({
  offset: 0,
  ids: new Map(),
});
const pending = createContext(false);

interface MdastNode {
  type: string;
  value?: string;
  url?: string;
  children?: MdastNode[];
}

const skipBareFileParents = new Set(['code', 'inlineCode', 'link', 'linkReference', 'html']);

function remarkBareFileLinks() {
  return (tree: MdastNode) => {
    const walk = (node: MdastNode) => {
      if (!Array.isArray(node.children) || skipBareFileParents.has(node.type)) return;
      const nextChildren: MdastNode[] = [];
      let changed = false;
      for (const child of node.children) {
        if (
          child.type === 'text' &&
          typeof child.value === 'string' &&
          child.value.toLowerCase().includes('file://')
        ) {
          const text = child.value;
          const matches = findBareFileUriMatches(text);
          if (matches.length > 0) {
            let cursor = 0;
            for (const hit of matches) {
              if (hit.start > cursor) {
                nextChildren.push({ type: 'text', value: text.slice(cursor, hit.start) });
              }
              nextChildren.push({
                type: 'link',
                url: hit.matched,
                children: [{ type: 'text', value: hit.matched }],
              });
              if (hit.trailing) {
                nextChildren.push({ type: 'text', value: hit.trailing });
              }
              cursor = hit.end;
            }
            if (cursor < text.length) {
              nextChildren.push({ type: 'text', value: text.slice(cursor) });
            }
            changed = true;
            continue;
          }
        }
        walk(child);
        nextChildren.push(child);
      }
      if (changed) node.children = nextChildren;
    };
    walk(tree);
  };
}

const extraRemarkPlugins = [remarkSafeHtml, remarkGithubAlerts, remarkBareFileLinks];
const remarkPlugins = [remarkGfm, remarkSafeHtml, remarkGithubAlerts, remarkBareFileLinks];
const MathMarkdown = lazy(() => import('./MathMarkdown.tsx'));

const RELATIVE_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;

function resolveMarkdownFileRef(
  rawHref: string | undefined,
  baseDir: string | undefined,
): FileLinkRef | undefined {
  if (!rawHref) return undefined;
  const direct = parseFileLink(rawHref);
  if (direct) return direct;
  if (!baseDir) return undefined;
  const trimmed = rawHref.trim();
  if (
    !trimmed ||
    trimmed.startsWith('/') ||
    trimmed.startsWith('\\') ||
    trimmed.startsWith('#') ||
    RELATIVE_SCHEME_RE.test(trimmed)
  ) {
    return undefined;
  }
  const withoutHash = trimmed.split(/[?#]/, 1)[0] ?? '';
  let decoded = withoutHash;
  try {
    decoded = decodeURIComponent(withoutHash);
  } catch {
    decoded = withoutHash;
  }
  const segments = decoded
    .replace(/\\/g, '/')
    .split('/')
    .filter((seg) => seg.length > 0 && seg !== '.');
  if (segments.length === 0 || segments.some((seg) => seg === '..')) return undefined;
  const sep = baseDir.includes('\\') && !baseDir.includes('/') ? '\\' : '/';
  const joined = `${baseDir.replace(/[\\/]+$/, '')}${sep}${segments.join(sep)}`;
  return parseFileLink(joined);
}

function richTextUrlTransform(value: string): string {
  if (parseWorkspaceSessionLink(value) || parseFileLink(value)) return value;
  return defaultUrlTransform(value);
}

function FileTypeIcon({ kind }: { kind: FileLinkIconKind }) {
  return (
    <svg
      className={`flow-file-chip-icon is-${kind}`}
      aria-hidden="true"
      width="13"
      height="13"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.9"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      {kind === 'html' || kind === 'code' ? (
        <path d="m8 9-4 3 4 3M16 9l4 3-4 3M13.5 5l-3 14" />
      ) : kind === 'image' ? (
        <>
          <rect x="3" y="4" width="18" height="16" rx="2.5" />
          <circle cx="8.5" cy="9.5" r="1.5" />
          <path d="m21 16-5-5L6 20" />
        </>
      ) : kind === 'pdf' ? (
        <>
          <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
          <path d="M14 2v6h6" />
          <path d="M8 15h8M8 18h5" />
        </>
      ) : kind === 'markdown' ? (
        <>
          <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
          <path d="M14 2v6h6M8 13h8M8 17h5" />
        </>
      ) : kind === 'directory' ? (
        <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
      ) : (
        <>
          <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
          <path d="M14 2v6h6" />
        </>
      )}
    </svg>
  );
}

function extractNodeText(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(extractNodeText).join('');
  if (isValidElement<{ children?: ReactNode }>(node)) {
    return extractNodeText(node.props.children);
  }
  return '';
}

function hasStyledInlineElement(node: ReactNode): boolean {
  if (isValidElement(node)) return true;
  if (Array.isArray(node)) return node.some(hasStyledInlineElement);
  return false;
}

function resolveFileChipDisplay(
  label: ReactNode,
  file: FileLinkRef,
  lineSuffix: string,
): { content: ReactNode; showLineSuffix: boolean } {
  const trimmed = extractNodeText(label).trim();
  if (
    !trimmed ||
    trimmed === file.rawHref ||
    trimmed === file.path ||
    trimmed === file.path + lineSuffix ||
    parseFileLink(trimmed)?.path === file.path
  ) {
    return { content: file.name, showLineSuffix: Boolean(lineSuffix) };
  }
  if (
    !hasStyledInlineElement(label) &&
    (trimmed === file.name || trimmed === file.name + lineSuffix)
  ) {
    return { content: file.name, showLineSuffix: Boolean(lineSuffix) };
  }
  return {
    content: label,
    showLineSuffix: Boolean(lineSuffix) && !trimmed.includes(lineSuffix),
  };
}

function FileLinkChip({
  file,
  label,
  onOpen,
}: {
  file: FileLinkRef;
  label?: ReactNode;
  onOpen: (ref: FileLinkRef) => void;
}) {
  const rawWithoutAnchor = file.rawHref.split(/[?#]/, 1)[0];
  const kind = classifyFileLinkIcon(
    rawWithoutAnchor.endsWith('/') || rawWithoutAnchor.endsWith('\\') ? `${file.name}/` : file.name,
  );
  const lineSuffix = formatLineSuffix(file.startLine, file.endLine);
  const fullTarget = file.path + lineSuffix;
  const display = resolveFileChipDisplay(label, file, lineSuffix);
  return (
    <button
      type="button"
      className={`flow-file-chip is-${kind}`}
      data-testid="file-link-chip"
      data-file-path={file.path}
      data-file-kind={kind}
      title={fullTarget}
      onClick={() => onOpen(file)}
    >
      <FileTypeIcon kind={kind} />
      <span className="flow-file-chip-label">
        <span className="flow-file-chip-name">{display.content}</span>
        {display.showLineSuffix && <span className="flow-file-chip-lines">{lineSuffix}</span>}
      </span>
    </button>
  );
}

function MarkdownLink({ href, children }: { href?: string; children?: ReactNode }) {
  const onOpenFile = useContext(FileLinkHandler);
  const onPreviewSession = useContext(SessionLinkHandler);
  const artifactPreview = useContext(ArtifactImagePreviewContext);
  const growing = useContext(pending);
  const sessionId = parseWorkspaceSessionLink(href);
  if (sessionId && onPreviewSession) {
    return (
      <SessionLinkChip sessionId={sessionId} onPreview={onPreviewSession}>
        {children}
      </SessionLinkChip>
    );
  }
  const external = webLink(href);
  if (external) {
    return (
      <a href={external} target="_blank" rel="noopener noreferrer">
        {children}
      </a>
    );
  }
  const fileRef = resolveMarkdownFileRef(href, artifactPreview?.baseDir);
  if (fileRef && onOpenFile) {
    const rawWithoutAnchor = fileRef.rawHref.split(/[?#]/, 1)[0];
    const kind = classifyFileLinkIcon(
      rawWithoutAnchor.endsWith('/') || rawWithoutAnchor.endsWith('\\')
        ? `${fileRef.name}/`
        : fileRef.name,
    );
    const showInlineImage =
      kind === 'image' &&
      Boolean(artifactPreview) &&
      !growing &&
      !isSensitiveArtifactPath(fileRef.path);
    if (showInlineImage) {
      return (
        <>
          <FileLinkChip file={fileRef} label={children} onOpen={onOpenFile} />
          <InlineArtifactImage
            file={fileRef}
            label={extractNodeText(children).trim() || fileRef.name}
            onOpenFile={onOpenFile}
          />
        </>
      );
    }
    return <FileLinkChip file={fileRef} label={children} onOpen={onOpenFile} />;
  }
  return <span>{children}</span>;
}

function MarkdownImage({ alt, src }: { alt?: string; src?: string }) {
  const onOpenFile = useContext(FileLinkHandler);
  const artifactPreview = useContext(ArtifactImagePreviewContext);
  const growing = useContext(pending);
  const external = webLink(src);
  if (external) {
    return (
      <span className="flow-recorded-image">
        <a href={external} target="_blank" rel="noopener noreferrer">
          查看图片{alt ? ' · ' + alt : ''}
        </a>
      </span>
    );
  }
  const fileRef = resolveMarkdownFileRef(src, artifactPreview?.baseDir);
  if (fileRef && onOpenFile) {
    const kind = classifyFileLinkIcon(fileRef.name);
    const showInlineImage =
      kind === 'image' &&
      Boolean(artifactPreview) &&
      !growing &&
      !isSensitiveArtifactPath(fileRef.path);
    if (showInlineImage) {
      return (
        <>
          <FileLinkChip file={fileRef} label={alt} onOpen={onOpenFile} />
          <InlineArtifactImage
            file={fileRef}
            label={alt?.trim() || fileRef.name}
            onOpenFile={onOpenFile}
          />
        </>
      );
    }
    return <FileLinkChip file={fileRef} label={alt} onOpen={onOpenFile} />;
  }
  return <span className="flow-recorded-image">{'［图片' + (alt ? ' · ' + alt : '') + '］'}</span>;
}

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
  if (language === 'carousel' && !growing) {
    return (
      <MarkdownCarousel
        source={code}
        renderSlide={(slideMd) => (
          <Markdown
            components={components}
            remarkPlugins={remarkPlugins}
            urlTransform={richTextUrlTransform}
          >
            {slideMd}
          </Markdown>
        )}
      />
    );
  }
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
  img: MarkdownImage,
  a: MarkdownLink,
  blockquote: MarkdownBlockquote,
  ...markdownTableComponents,
  input: ({ checked }) => <input type="checkbox" checked={!!checked} disabled />,
};

const Chunk = memo(function Chunk({ content, growing }: { content: string; growing: boolean }) {
  // While streaming an unclosed long fenced code block, render lightweight plain text
  // without running full Markdown AST parsing on every token. Once closed or settled,
  // full Markdown semantics and syntax highlighting take over.
  const openFence = growing ? detectOpenLongFence(content) : null;
  if (openFence) {
    return (
      <pending.Provider value={true}>
        <Code code={openFence.code} language={openFence.language} />
      </pending.Provider>
    );
  }
  const source = growing ? repairStreamingMarkdown(content) : content;
  const text =
    source.includes('$') || source.includes('\\(') || source.includes('\\[')
      ? normalizeMath(source)
      : source;
  const plain = (
    <Markdown
      components={components}
      remarkPlugins={remarkPlugins}
      urlTransform={richTextUrlTransform}
    >
      {text}
    </Markdown>
  );
  return (
    <pending.Provider value={growing}>
      {hasMath(text) ? (
        <Suspense fallback={plain}>
          <MathMarkdown
            source={text}
            components={components}
            urlTransform={richTextUrlTransform}
            extraRemarkPlugins={extraRemarkPlugins}
          />
        </Suspense>
      ) : (
        plain
      )}
    </pending.Provider>
  );
});

const ChunkScope = memo(function ChunkScope({
  offset,
  ids,
  content,
  growing,
}: {
  offset: number;
  ids: ReadonlyMap<number, string>;
  content: string;
  growing: boolean;
}) {
  const scope = useMemo(() => ({ offset, ids }), [offset, ids]);
  return (
    <blockScope.Provider value={scope}>
      <Chunk content={content} growing={growing} />
    </blockScope.Provider>
  );
});

export const RichText = memo(function RichText({
  text,
  active = false,
  messageId,
  onOpenFile,
}: {
  messageId?: string;
  text: string;
  active?: boolean;
  onOpenFile?: (ref: FileLinkRef) => void;
}) {
  const inheritedOnOpenFile = useContext(FileLinkHandler);
  const effectiveOnOpenFile = onOpenFile ?? inheritedOnOpenFile;
  const visible = useThrottledText(text, active);
  const chunkStateRef = useRef<IncrementalChunkState | null>(null);
  const chunks = useMemo(() => {
    const next = splitChunksIncremental(chunkStateRef.current, visible);
    chunkStateRef.current = next;
    return next.chunks;
  }, [visible]);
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
  const content = (
    <div className="markdown">
      {chunks.map((chunk, index) => (
        <ChunkScope
          key={chunk.start}
          offset={chunk.start}
          ids={ids}
          content={chunk.content}
          growing={active && index === chunks.length - 1}
        />
      ))}
    </div>
  );
  return onOpenFile ? (
    <FileLinkHandler.Provider value={effectiveOnOpenFile}>{content}</FileLinkHandler.Provider>
  ) : (
    content
  );
});
