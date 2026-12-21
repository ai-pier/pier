import { parsePromptEnvelopes, type Detail } from '@ai-pier/core';
import { Icon } from './Icon.tsx';
import type { ComposerForkPlan } from './useComposerFork.ts';

export function QueuedMessagesSummary({ messages }: { messages?: Detail['queuedMessages'] }) {
  if (!messages?.length) return null;
  return (
    <details className="reply-queue" data-testid="reply-queue">
      <summary>
        已排队 {messages.length} 条
        <span>{parsePromptEnvelopes(messages[0].text).text || '图片'}</span>
      </summary>
      <ol>
        {messages.map((m) => (
          <li key={m.id}>{parsePromptEnvelopes(m.text).text || '图片'}</li>
        ))}
      </ol>
    </details>
  );
}

export function ForkArmedBanner({
  plan,
  busy,
  onCancel,
}: {
  plan: ComposerForkPlan;
  busy: boolean;
  onCancel(): void;
}) {
  return (
    <div className="fork-armed-banner" role="status" data-testid="fork-armed-banner">
      <span>
        <Icon name="gitBranch" size={13} />
        <strong>已确认 Fork 切换：</strong>发送此消息将保留原会话，并新建绑定「
        {plan.provider.label}」{plan.model ? `（${plan.model}）` : ''}的会话
      </span>
      <button type="button" className="quiet-link-btn" disabled={busy} onClick={onCancel}>
        取消切换
      </button>
    </div>
  );
}

export function ComposerContextBar({
  cwd,
  resumesOnSend,
}: {
  cwd?: string;
  resumesOnSend?: boolean;
}) {
  if (!cwd && !resumesOnSend) return null;
  const folder = cwd ? cwd.split(/[\\/]/).filter(Boolean).at(-1) || cwd : '';
  return (
    <div className="compose-context">
      {cwd && (
        <span className="compose-context-cwd" title={cwd}>
          <Icon name="folder" size={12} />
          <span>{folder}</span>
        </span>
      )}
      {resumesOnSend && <span className="compose-context-note">发送时自动恢复原会话</span>}
    </div>
  );
}
