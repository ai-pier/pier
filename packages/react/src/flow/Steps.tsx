import { memo, useEffect, useRef, useLayoutEffect, useState, type ReactNode } from 'react';
import type { FileChange, Presentation, StepStatus, ToolBody, ToolBodyRef } from '@ai-pier/core';
import { normalizePlanStepStatus, type PlanStepItem } from '@ai-pier/core/timeline';
import type { PierToolBodyLoader } from '../tool-body-loader.ts';
import type { PierLocale } from '../primitives/shared.ts';
import { tokenizeThinkingText, thinkingPlainText } from './rich-content/thinking-text.ts';
import { diffLines } from './rich-content/diff-lines.ts';
import { print, record, rows, string } from './view-data.ts';
import { RichText } from './RichText.tsx';
import { elapsed } from './duration.ts';
import { noticeStatusLabels as statuses, resolveNoticeHeading } from './notice-heading.ts';
import {
  planCompactFocus,
  planStepStatusLabel,
  summarizePlanSteps,
  type PlanStepState,
  type PlanSummary,
} from './plan-presentation.ts';

type Tool = Extract<Presentation, { kind: 'tool' }>;
type Plan = Extract<Presentation, { kind: 'plan' }>;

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
  let content = change.diff;
  if (content === undefined && change.before !== undefined && change.after !== undefined) {
    const ops = diffLines(change.before.split('\n'), change.after.split('\n'), 8000, 350);
    if (ops)
      content = ops.map((op) => ({ same: ' ', add: '+', del: '-' })[op.kind] + op.text).join('\n');
  }
  if (content === undefined)
    return (
      <>
        <LabeledValue title="变更前" value={change.before} />
        <LabeledValue title="变更后" value={change.after} />
      </>
    );
  return (
    <pre className="flow-diff" data-testid="diff">
      <code>
        {content.split('\n').map((line, i) => (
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

export function PlanStatusGlyph({
  state,
  active,
  size = 14,
}: {
  state: PlanStepState;
  active: boolean;
  size?: number;
}) {
  if (state === 'in_progress') {
    return active ? (
      <span className="flow-plan-spinner" aria-hidden="true" />
    ) : (
      <StepIcon name="in_progress" size={size} />
    );
  }
  switch (state) {
    case 'completed':
      return <StepIcon name="completed" size={size} />;
    case 'pending':
      return <StepIcon name="pending" size={size} />;
    case 'skipped':
      return <StepIcon name="skipped" size={size} />;
    case 'failed':
      return <StepIcon name="failed" size={size} />;
    case 'cancelled':
      return <StepIcon name="interrupted" size={size} />;
    default:
      return <StepIcon name="unknown" size={size} />;
  }
}

export function PlanProgressBar({ summary }: { summary: PlanSummary }) {
  return (
    <div
      className="flow-plan-progress"
      role="progressbar"
      aria-valuemin={0}
      aria-valuemax={summary.total}
      aria-valuenow={summary.completed}
      aria-label={`${summary.completed} / ${summary.total}`}
    >
      {summary.completedPercent > 0 && (
        <span
          className="flow-plan-progress-seg is-completed"
          style={{ width: `${summary.completedPercent}%` }}
        />
      )}
      {summary.skippedPercent > 0 && (
        <span
          className="flow-plan-progress-seg is-skipped"
          style={{ width: `${summary.skippedPercent}%` }}
        />
      )}
      {summary.failedPercent > 0 && (
        <span
          className="flow-plan-progress-seg is-failed"
          style={{ width: `${summary.failedPercent}%` }}
        />
      )}
    </div>
  );
}

export function PlanStepList({
  steps,
  active,
  locale = 'zh',
}: {
  steps: readonly PlanStepItem[];
  active: boolean;
  locale?: PierLocale;
}) {
  return (
    <ol className="flow-plan-list">
      {steps.map((s, i) => {
        const state = normalizePlanStepStatus(s.status);
        const label = planStepStatusLabel(s.status, state, locale);
        return (
          <li key={i} className="flow-plan-item" data-plan-status={state}>
            <span
              role="img"
              aria-label={label}
              title={label}
              className="flow-plan-item-icon"
              data-plan-status={state}
            >
              <PlanStatusGlyph state={state} active={active} size={14} />
            </span>
            <span className="flow-plan-item-text">{s.text}</span>
            <span className="flow-plan-item-status" data-plan-status={state}>
              {label}
            </span>
          </li>
        );
      })}
    </ol>
  );
}

export interface PlanStepProps {
  plan: Plan;
  text: string;
  active: boolean;
  compact?: boolean;
  locale?: PierLocale;
}

export const PlanStep = memo(function PlanStep({
  plan,
  text,
  active,
  compact = false,
  locale = 'zh',
}: PlanStepProps) {
  const isEn = locale === 'en';
  const steps = plan.steps ?? [];
  const hasSteps = steps.length > 0;
  const note = text.trim();
  const summary = hasSteps ? summarizePlanSteps(steps) : undefined;

  if (compact && hasSteps && summary) {
    const compactLeadState: PlanStepState = summary.failed > 0 ? 'failed' : 'completed';
    const focus = planCompactFocus(summary, locale);
    return (
      <Disclosure
        testId="plan-compact"
        className="flow-plan-compact"
        label={
          <>
            <span
              className="flow-step-status flow-plan-compact-icon"
              data-plan-status={compactLeadState}
              aria-hidden="true"
            >
              <PlanStatusGlyph state={compactLeadState} active={false} size={13} />
            </span>
            <span className="flow-plan-compact-verb">{isEn ? 'Updated steps' : '更新步骤'}</span>
            <span className="flow-plan-compact-sep" aria-hidden="true">
              ·
            </span>
            <span className="flow-plan-compact-count">
              {isEn
                ? `${summary.completed} / ${summary.total} done`
                : `${summary.completed} / ${summary.total} 已完成`}
            </span>
            {focus && (
              <>
                <span className="flow-plan-compact-sep" aria-hidden="true">
                  ·
                </span>
                <span className="flow-plan-compact-focus" title={focus}>
                  {focus}
                </span>
              </>
            )}
            <StepChevron />
          </>
        }
      >
        {note && (
          <div className="flow-plan-note">
            <RichText text={text} active={false} />
          </div>
        )}
        <PlanStepList steps={steps} active={false} locale={locale} />
      </Disclosure>
    );
  }

  return (
    <section
      className={'flow-plan' + (hasSteps ? ' flow-plan-steps' : ' flow-plan-doc')}
      data-testid="plan"
      data-plan-variant={hasSteps ? 'steps' : 'document'}
    >
      <div className="flow-plan-head">
        <div className="flow-plan-title">
          {hasSteps && (
            <span className="flow-plan-title-icon" aria-hidden="true">
              <StepIcon name="checklist" size={14} />
            </span>
          )}
          <strong>{hasSteps ? (isEn ? 'Steps' : '步骤清单') : isEn ? 'Plan' : '计划'}</strong>
        </div>
        {summary && (
          <div className="flow-plan-meta" data-testid="plan-progress">
            <span className="flow-plan-pill">
              {isEn
                ? `${summary.completed} / ${summary.total} done`
                : `${summary.completed} / ${summary.total} 已完成`}
            </span>
            {summary.skipped > 0 && (
              <span className="flow-plan-pill is-skipped">
                {isEn ? `${summary.skipped} skipped` : `${summary.skipped} 已跳过`}
              </span>
            )}
            {summary.failed > 0 && (
              <span className="flow-plan-pill is-failed">
                {isEn ? `${summary.failed} failed` : `${summary.failed} 失败`}
              </span>
            )}
            {summary.cancelled > 0 && (
              <span className="flow-plan-pill is-cancelled">
                {isEn ? `${summary.cancelled} cancelled` : `${summary.cancelled} 已取消`}
              </span>
            )}
          </div>
        )}
      </div>
      {summary && <PlanProgressBar summary={summary} />}
      {note && (
        <div className="flow-plan-note">
          <RichText text={text} active={hasSteps ? false : active} />
        </div>
      )}
      {hasSteps && <PlanStepList steps={steps} active={active} locale={locale} />}
    </section>
  );
});

export const Reasoning = memo(function Reasoning({ text }: { text: string }) {
  const raw = text.trim(),
    preview = raw.replace(/\s+/g, ' ');
  const [open, setOpen] = useState(false),
    [overflow, setOverflow] = useState(false);
  const ref = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    const node = ref.current;
    if (!node || open) return;
    const measure = () => setOverflow(node.scrollWidth > node.clientWidth + 1);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [preview, open]);
  if (!raw) return null;
  const expandable = open || overflow || /[\r\n]/.test(raw);
  const tokens = tokenizeThinkingText(open ? raw : preview);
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
      <span
        ref={ref}
        className="flow-thought"
        title={!open ? thinkingPlainText(tokens) : undefined}
      >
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
export const Notice = memo(function Notice({
  notice,
  text,
}: {
  notice: Extract<Presentation, { kind: 'notice' }>;
  text: string;
}) {
  const heading = resolveNoticeHeading(notice);
  const title = (
    <>
      <strong data-notice-decomposed={heading.decomposed ? 'codex-turn-outcome' : undefined}>
        {heading.label}
      </strong>
      {heading.status && <Status value={heading.status} />}
    </>
  );
  const body = text && text !== notice.title ? text : undefined;
  if (!body && notice.detail === undefined) return <div className="flow-notice">{title}</div>;
  return (
    <Disclosure className="flow-notice" label={title}>
      {body && <p className="flow-lines">{body}</p>}
      <LabeledValue title="详情" value={notice.detail} />
    </Disclosure>
  );
});
