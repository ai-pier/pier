import type { SettingsConflictDecision, SettingsConflictErrorFact } from './composer-conflict.ts';

interface SettingsConflictRecoveryProps {
  decision: SettingsConflictDecision;
  error: SettingsConflictErrorFact;
  blockedReason?: string;
  actionDisabled?: boolean;
  isEn?: boolean;
  onRecover(): void;
}

function fieldLabel(field: string, isEn: boolean): string {
  if (isEn) {
    return (
      {
        permissionMode: 'permission mode',
        model: 'model',
        effort: 'thinking effort',
        provider: 'model provider',
      }[field] ?? field
    );
  }
  return (
    {
      permissionMode: '权限模式',
      model: '模型',
      effort: '思考深度',
      provider: '模型通道',
    }[field] ?? field
  );
}

function bodyText(decision: SettingsConflictDecision, isEn: boolean): string {
  const fields = decision.fields.map((field) => fieldLabel(field, isEn));
  const fieldText = fields.length
    ? fields.join(isEn ? ', ' : '、')
    : isEn
      ? 'the requested settings'
      : '所请求的设置';

  if (decision.blocked) {
    return isEn
      ? 'This session is read-only or cannot accept a message right now. Your draft is kept; restore the native session or use the recovery actions below.'
      : '当前会话只读或暂时无法接收消息，不能插话或开启新轮次。草稿已保留，请先恢复原会话，或使用下方恢复操作。';
  }

  if (decision.action === 'queue') {
    return isEn
      ? `The current turn rejected ${fieldText}. You can queue the message without those settings; they stay for the next turn.`
      : `当前轮次不能应用${fieldText}。可先不带这些设置排队发送，设置会保留到下一轮。`;
  }

  if (decision.action === 'interject') {
    if (decision.reason === 'permission') {
      return isEn
        ? 'The active turn cannot change its permission mode. Send the message as an interjection with the current mode; your permission choice stays for the next turn.'
        : '当前轮次不能更改权限模式。可先按当前权限把内容作为插话发出，权限选择保留到下一轮。';
    }
    return isEn
      ? `The active turn cannot apply ${fieldText} yet. Send the message without those settings; they stay for the next turn.`
      : `当前轮次正在执行，暂不能应用${fieldText}。可先不带这些设置把内容作为插话发出，设置保留到下一轮。`;
  }

  if (decision.appliesSettingsNextTurn) {
    return isEn
      ? `The previous turn has ended. Sending now starts a new turn and applies the retained ${fieldText}.`
      : `上一轮已结束，再次发送将开启新一轮，并应用已保留的${fieldText}。`;
  }

  return isEn
    ? 'The previous turn has ended. You can send the retained message directly now.'
    : '上一轮已结束，现在可以直接发送这条内容。';
}

function actionLabel(decision: SettingsConflictDecision, isEn: boolean): string {
  if (decision.action === 'queue') return isEn ? 'Queue without settings' : '不带设置排队发送';
  if (decision.action === 'interject')
    return isEn ? 'Send as interjection' : '作为插话发送，设置留待下一轮';
  if (decision.action === 'next-turn') {
    return decision.appliesSettingsNextTurn
      ? isEn
        ? 'Send as next turn'
        : '作为新一轮发送'
      : isEn
        ? 'Send directly'
        : '直接发送';
  }
  return '';
}

export function SettingsConflictRecovery({
  decision,
  error,
  blockedReason,
  actionDisabled = false,
  isEn = false,
  onRecover,
}: SettingsConflictRecoveryProps) {
  const actionTestId =
    decision.action === 'queue'
      ? 'send-as-queue'
      : decision.action === 'interject'
        ? 'send-as-interjection'
        : 'send-as-next-turn';

  return (
    <div className="settings-conflict" data-testid="settings-conflict-recovery">
      <p className="settings-conflict-headline">
        <strong>{isEn ? 'Message not sent.' : '这条消息没有发送。'}</strong>
      </p>
      <p className="settings-conflict-body" data-testid="settings-conflict-body">
        {bodyText(decision, isEn)}
      </p>
      {decision.blocked && blockedReason && (
        <p className="settings-conflict-blocker" data-testid="settings-conflict-blocker">
          {blockedReason}
        </p>
      )}
      <div data-testid="settings-conflict-actions" className="settings-conflict-actions">
        {decision.action !== 'none' && (
          <button
            type="button"
            className="text-button settings-conflict-action"
            data-testid={actionTestId}
            disabled={actionDisabled}
            onClick={onRecover}
          >
            {actionLabel(decision, isEn)}
          </button>
        )}
      </div>
      <details className="settings-conflict-details">
        <summary>{isEn ? 'Original error details' : '原始错误详情'}</summary>
        <dl>
          <div>
            <dt>code</dt>
            <dd>{error.code}</dd>
          </div>
          {error.status !== undefined && (
            <div>
              <dt>status</dt>
              <dd>{error.status}</dd>
            </div>
          )}
          {error.requestId && (
            <div>
              <dt>requestId</dt>
              <dd>{error.requestId}</dd>
            </div>
          )}
          {error.message && (
            <div>
              <dt>message</dt>
              <dd>{error.message}</dd>
            </div>
          )}
          {error.details !== undefined && (
            <div>
              <dt>details</dt>
              <dd>
                <pre>{JSON.stringify(error.details, null, 2)}</pre>
              </dd>
            </div>
          )}
        </dl>
      </details>
    </div>
  );
}
