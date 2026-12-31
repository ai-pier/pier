import { memo, useEffect, useMemo, useRef, useLayoutEffect, useState, type ReactNode } from 'react';
import type { FileChange, Presentation, StepStatus, ToolBody, ToolBodyRef } from '@ai-pier/core';
import type { PierToolBodyLoader } from '../tool-body-loader.ts';
import { resolveFileChangeDiff, tokenizeThinkingTextCached } from './steps-cache.ts';
import { observeElementResize } from './steps-observer.ts';
import { print, record, rows, string } from './view-data.ts';
import { elapsed } from './duration.ts';
import { noticeStatusLabels as statuses } from './notice-heading.ts';

type Tool = Extract<Presentation, { kind: 'tool' }>;

// Persona's ActionRow and ThinkingRow share a 16px status slot and an 18px chevron slot.
// The marks use its ui/icons.tsx paths, in the same 24-unit viewBox.
const marks = {
  completed: <path d="M20 6L9 17l-5-5" />,
  failed: <path d="M18 6L6 18M6 6l12 12" />,
  interrupted: <rect x="5" y="5" width="14" height="14" rx="2" />,
  unknown: <circle cx="12" cy="12" r="7" />,
  running: (
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="M12 7v5l3 2" />
    </>
  ),
  pending: <circle cx="12" cy="12" r="8" />,
  in_progress: (
    <>
      <circle cx="12" cy="12" r="8" />
      <circle cx="12" cy="12" r="3" fill="currentColor" stroke="none" />
    </>
  ),
  skipped: (
    <>
      <circle cx="12" cy="12" r="8" />
      <path d="M8.5 15.5 15.5 8.5" />
    </>
  ),
  checklist: (
    <>
      <path d="M10 6h10M10 12h10M10 18h10" />
      <path d="M3.5 6.5 5 8l3-3" />
      <circle cx="5" cy="12" r="1.3" fill="currentColor" stroke="none" />
      <circle cx="5" cy="18" r="1.3" fill="currentColor" stroke="none" />
    </>
  ),
  spark: (
    <path
      d="M12 2l2.4 7.2L22 12l-7.6 2.8L12 22l-2.4-7.2L2 12l7.6-2.8z"
      fill="currentColor"
      stroke="none"
    />
  ),
  command: (
    <>
      <rect x="2" y="4" width="20" height="16" rx="2.5" />
      <path d="m6 9 3 3-3 3M12 15h5" />
    </>
  ),
  read: (
    <>
      <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
      <path d="M14 2v6h6" />
    </>
  ),
  edit: <path d="M17 3a2.8 2.8 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5z" />,
  tool: (
    <path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z" />
  ),
  chevron: <path d="M9 6l6 6-6 6" />,
};
export function StepIcon({ name, size = 13 }: { name: keyof typeof marks; size?: number }) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={name === 'chevron' ? 2.2 : 1.8}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      {marks[name]}
    </svg>
  );
}
export function StepChevron({ visible = true }: { visible?: boolean }) {
  return (
    <span className="flow-step-chevron" aria-hidden="true">
      {visible && <StepIcon name="chevron" />}
    </span>
  );
}

export function Disclosure({
  label,
  children,
  className = '',
  testId,
  defaultOpen = false,
}: {
  label: ReactNode;
  children: ReactNode;
  className?: string;
  testId?: string;
  defaultOpen?: boolean;
}) {
  const [override, setOverride] = useState<boolean>();
  const open = override ?? defaultOpen;
  return (
    <details className={'flow-disclosure ' + className} data-testid={testId} open={open}>
      <summary
        onClick={(event) => {
          event.preventDefault();
          setOverride((current) => !(current ?? defaultOpen));
        }}
      >
        {label}
      </summary>
      {open && <div className="flow-inside">{children}</div>}
    </details>
  );
}
export function Status({ value }: { value: StepStatus }) {
  return (
    <span className={'flow-status flow-status-' + value} data-status={value}>
      {statuses[value]}
    </span>
  );
}
function LabeledValue({ title, value }: { title: string; value: unknown }) {
  if (value === undefined) return null;
  // Native results may be a sequence of text blocks. Keep their boundaries without escaping their content as JSON.
  const parts =
    Array.isArray(value) && value.length && value.every((v) => typeof v === 'string')
      ? value
      : [value];
  return (
    <section className="flow-value">
      <small>{title}</small>
      {parts.map((v, i) => (
        <pre key={i}>{print(v)}</pre>
      ))}
    </section>
  );
}

function DiffContent({ change }: { change: FileChange }) {
  const content = useMemo(() => resolveFileChangeDiff(change), [change]);
  const lines = useMemo(() => (content === undefined ? null : content.split('\n')), [content]);
  if (!lines)
    return (
      <>
        <LabeledValue title="变更前" value={change.before} />
        <LabeledValue title="变更后" value={change.after} />
      </>
    );
  return (
    <pre className="flow-diff" data-testid="diff">
      <code>
        {lines.map((line, i) => (
          <span
            key={i}
            className={
              line.startsWith('@@')
                ? 'hunk'
                : line.startsWith('+')
                  ? 'added'
                  : line.startsWith('-')
                    ? 'removed'
                    : ''
            }
          >
            {line}
            {'\n'}
          </span>
        ))}
      </code>
    </pre>
  );
}
function FileDiff({ change }: { change: FileChange }) {
  const title = (
    <>
      <span className="flow-filename">
        {change.path}
        {change.movePath && ' → ' + change.movePath}
      </span>
      {change.kind && <small>{change.kind}</small>}
    </>
  );
  return change.diff !== undefined || change.before !== undefined || change.after !== undefined ? (
    <Disclosure className="flow-file" label={title}>
      <DiffContent change={change} />
    </Disclosure>
  ) : (
    <p>{title}</p>
  );
}
function Questions({ questions }: { questions: Record<string, unknown>[] }) {
  return (
    <div className="flow-questions">
      {questions.map((q, i) => (
        <section key={i}>
          <strong>{string(q.question) || string(q.header) || string(q.id)}</strong>
          <ul>
            {rows(q.options).map((o, j) => (
              <li key={j}>
                {string(o.label)}
                {string(o.description) && <span>{string(o.description)}</span>}
              </li>
            ))}
          </ul>
        </section>
      ))}
    </div>
  );
}
function ToolFields({ body, showCommand = false }: { body: ToolBody; showCommand?: boolean }) {
  const questions = rows(record(body.input) ? body.input.questions : undefined);
  return (
    <>
      {showCommand && <LabeledValue title="命令" value={body.command?.text} />}
      {!!questions.length && <Questions questions={questions} />}
      {!!body.changes?.length && (
        <div className="flow-changes">
          {body.changes.map((change, i) => (
            <FileDiff key={i} change={change} />
          ))}
        </div>
      )}
      <LabeledValue title="输入" value={body.input} />
      <LabeledValue title="输出" value={body.output} />
    </>
  );
}

function DeferredToolFields({
  client,
  sessionId,
  reference,
  commandPreview,
}: {
  client: PierToolBodyLoader;
  sessionId: string;
  reference: ToolBodyRef;
  commandPreview?: string;
}) {
  const [loaded, setResult] = useState<{
    client: PierToolBodyLoader;
    result: { body: ToolBody } | { error: string };
  }>();
  const { turnId, itemId, revision } = reference;
  useEffect(() => {
    const abort = new AbortController();
    void client
      .readToolBody(sessionId, { turnId, itemId, revision }, { signal: abort.signal })
      .then(
        (body) => {
          if (!abort.signal.aborted) setResult({ client, result: { body } });
        },
        (error) => {
          if (!abort.signal.aborted)
            setResult({
              client,
              result: { error: error instanceof Error ? error.message : '无法读取工具详情。' },
            });
        },
      );
    return () => abort.abort();
  }, [client, sessionId, turnId, itemId, revision]);
  const result = loaded?.client === client ? loaded.result : undefined;
  if (!result) return <p role="status">正在读取工具详情…</p>;
  if ('error' in result) return <p role="alert">{result.error}</p>;
  return (
    <ToolFields
      body={result.body}
      showCommand={!!result.body.command && result.body.command.text !== commandPreview}
    />
  );
}

export const ToolStep = memo(function ToolStep({
  tool,
  live,
  client,
  sessionId,
}: {
  tool: Tool;
  live: boolean;
  client?: PierToolBodyLoader;
  sessionId?: string;
}) {
  const path = tool.readPath ?? tool.changes?.[0]?.path;
  const duration =
    tool.durationMs !== undefined && tool.durationMs >= 30_000 && tool.status !== 'running'
      ? elapsed(tool.durationMs)
      : undefined;
  return (
    <Disclosure
      testId="tool-step"
      className="flow-tool"
      label={
        <>
          <span
            role="img"
            aria-label={statuses[tool.status]}
            title={statuses[tool.status]}
            className="flow-step-status"
            data-status={tool.status}
          >
            {live && tool.status === 'running' ? (
              <span className="flow-work-spinner" />
            ) : (
              <StepIcon name={tool.status} />
            )}
          </span>
          {tool.command ? (
            <span className="flow-action-subject" title={tool.command.title || tool.command.text}>
              {tool.command.text}
            </span>
          ) : path ? (
            <>
              <span className="flow-action-verb">
                {tool.actionKind === 'read' ? '读取' : tool.name}
              </span>
              <span className="flow-file-chip" title={path}>
                <StepIcon name="read" size={12} />
                <span>{path.split(/[/\\]/).pop() || path}</span>
              </span>
            </>
          ) : (
            <>
              <span className="flow-action-verb">调用</span>
              <span className="flow-action-subject" title={tool.name}>
                {tool.name}
              </span>
            </>
          )}
          {duration && (
            <span className="flow-action-duration" title={'耗时 ' + duration}>
              {duration}
            </span>
          )}
          <StepChevron />
        </>
      }
    >
      {(tool.callId || tool.durationMs !== undefined || tool.exitCode !== undefined) && (
        <div className="flow-facts">
          {tool.callId && (
            <span>
              调用 ID <code>{tool.callId}</code>
            </span>
          )}
          {tool.durationMs !== undefined && <span>耗时 {tool.durationMs} ms</span>}
          {tool.exitCode !== undefined && <span>退出码 {tool.exitCode}</span>}
        </div>
      )}
      {tool.bodyRef ? (
        client && sessionId ? (
          <DeferredToolFields
            key={JSON.stringify([
              sessionId,
              tool.bodyRef.turnId,
              tool.bodyRef.itemId,
              tool.bodyRef.revision,
            ])}
            client={client}
            sessionId={sessionId}
            reference={tool.bodyRef}
            commandPreview={tool.command?.text}
          />
        ) : (
          <p role="status">此界面未连接工具详情。</p>
        )
      ) : (
        <ToolFields body={tool} />
      )}
    </Disclosure>
  );
});

export {
  PlanProgressBar,
  PlanStatusGlyph,
  PlanStep,
  PlanStepList,
  type PlanStepProps,
} from './PlanStep.tsx';

export const Reasoning = memo(function Reasoning({ text }: { text: string }) {
  const raw = text.trim();
  const preview = useMemo(() => raw.replace(/\s+/g, ' '), [raw]);
  const [open, setOpen] = useState(false);
  const [overflow, setOverflow] = useState(false);
  const ref = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    const node = ref.current;
    if (!node || open) return;
    const measure = () => {
      const next = node.scrollWidth > node.clientWidth + 1;
      setOverflow((prev) => (prev === next ? prev : next));
    };
    measure();
    return observeElementResize(node, measure);
  }, [preview, open]);
  const tokenized = useMemo(
    () => (raw ? tokenizeThinkingTextCached(open ? raw : preview) : null),
    [raw, preview, open],
  );
  if (!raw || !tokenized) return null;
  const expandable = open || overflow || /[\r\n]/.test(raw);
  const { tokens, plainText } = tokenized;
  return (
    <div
      className="flow-reason"
      data-testid="reasoning"
      role={expandable ? 'button' : undefined}
      tabIndex={expandable ? 0 : undefined}
      aria-expanded={expandable ? open : undefined}
      onClick={(e) => {
        if (!expandable) return;
        const selection = window.getSelection();
        if (
          open &&
          selection &&
          !selection.isCollapsed &&
          e.currentTarget.contains(selection.anchorNode)
        )
          return;
        setOpen((o) => !o);
      }}
      onKeyDown={(e) => {
        if (expandable && (e.key === 'Enter' || e.key === ' ')) {
          e.preventDefault();
          setOpen((o) => !o);
        }
      }}
    >
      <span aria-hidden="true" className="flow-step-status">
        <StepIcon name="spark" />
      </span>
      <span ref={ref} className="flow-thought" title={!open ? plainText : undefined}>
        {tokens.map((t, i) =>
          t.kind === 'strong' ? (
            <strong key={i}>{t.value}</strong>
          ) : t.kind === 'code' ? (
            <code key={i}>{t.value}</code>
          ) : (
            t.value
          ),
        )}
      </span>
      <StepChevron visible={expandable} />
    </div>
  );
});
export {
  FailureActionLinks,
  Notice,
  type FailureActionLinksProps,
  type NoticeProps,
} from './NoticeCard.tsx';
