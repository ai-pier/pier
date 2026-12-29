import type { Access } from '@ai-pier/core';
import { readOnlyReason } from './composer-access.ts';
import type { SettingsConflictDecision, SettingsConflictErrorFact } from './composer-conflict.ts';

interface SettingsConflictRecoveryProps {
  decision: SettingsConflictDecision;
  error: SettingsConflictErrorFact;
  access: Access;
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
        serviceTier: 'speed tier',
        provider: 'model provider',
      }[field] ?? field
    );
  }
  return (
    {
      permissionMode: '权限模式',
      model: '模型',
      effort: '思考深度',
      serviceTier: '速度档位',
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

  if (decision.active) {
    if (decision.reason === 'permission') {
      return isEn
        ? 'Permission mode cannot change mid-turn.' +
            (decision.holdsSettings ? ' Your choice is saved for the next turn.' : '')
        : '本轮不能更改权限模式。' + (decision.holdsSettings ? '所选权限留到下一轮。' : '');
    }
    if (decision.holdsSettings) {
      return isEn
        ? `Changes to ${fieldText} are saved for the next turn.`
        : `本轮沿用原设置，${fieldText}留到下一轮。`;
    }
    return isEn ? `This turn cannot apply ${fieldText}.` : `本轮不能应用${fieldText}。`;
  }

  if (decision.appliesSettingsNextTurn) {
    return isEn
      ? `The previous turn ended. The new turn will use your saved ${fieldText}.`
      : `上一轮已结束，新一轮将应用${fieldText}。`;
  }
  return isEn ? 'The previous turn has ended.' : '上一轮已结束。';
}

function actionLabel(decision: SettingsConflictDecision, isEn: boolean): string {
  if (decision.action === 'queue') return isEn ? 'Queue message' : '排队发送';
  if (decision.action === 'interject') return isEn ? 'Send as interjection' : '作为插话发送';
  if (decision.action === 'next-turn') {
    return decision.appliesSettingsNextTurn
      ? isEn
        ? 'Send with settings'
        : '应用设置并发送'
      : isEn
        ? 'Send directly'
        : '直接发送';
  }
  return '';
}

export function SettingsConflictRecovery({
  decision,
  error,
  access,
  actionDisabled = false,
  isEn = false,
  onRecover,
}: SettingsConflictRecoveryProps) {
  const blockedAccess = decision.blocked && access.mode === 'read-only' ? access : undefined;
  const actionTestId =
    decision.action === 'queue'
      ? 'send-as-queue'
      : decision.action === 'interject'
        ? 'send-as-interjection'
        : 'send-as-next-turn';

  return (
    <div className="settings-conflict" data-testid="settings-conflict-recovery">
      <div role="status" aria-atomic="true" className="settings-conflict-message">
        <p className="settings-conflict-headline">
          <strong>{isEn ? 'Message not sent.' : '这条消息没有发送。'}</strong>
          {isEn ? ' Draft saved.' : '草稿已保留。'}
        </p>
        <p className="settings-conflict-body" data-testid="settings-conflict-body">
          {blockedAccess
            ? (readOnlyReason(blockedAccess, isEn) ??
              (isEn
                ? 'This session is read-only. Sending is unavailable.'
                : '当前会话只读，无法发送。'))
            : bodyText(decision, isEn)}
        </p>
      </div>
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
          {blockedAccess && (
            <div>
              <dt>access</dt>
              <dd>
                <pre>{JSON.stringify(blockedAccess, null, 2)}</pre>
              </dd>
            </div>
          )}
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
