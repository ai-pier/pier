import { useState } from 'react';
import type { PierWebPluginHost, PierWebSlotContexts } from '@ai-pier/core/plugin';
import type {
  MatterIntakeRecord,
  MatterIntakeRouteInput,
  MatterWorkspaceSnapshot,
} from '../model.ts';
import type { MattersClient } from '../client.ts';
import { PierSelect } from '../../../../packages/react/src/primitives/PierSelect.tsx';
import { Icon } from './Icon.tsx';

function formatError(err: unknown, isEn: boolean): string {
  if (err instanceof Error && err.message.trim()) {
    return err.message.trim().split(/\r?\n/)[0].slice(0, 180);
  }
  return isEn ? 'Action failed. Please try again.' : '操作失败，请重试。';
}

function IntakeSuggestionCard({
  workspace,
  host,
  context,
  intake,
  busy,
  onSubmit,
}: {
  workspace: MatterWorkspaceSnapshot;
  host: PierWebPluginHost;
  context: PierWebSlotContexts['composer.top'];
  intake: MatterIntakeRecord;
  busy: boolean;
  onSubmit(action: 'dismiss' | 'apply', input?: MatterIntakeRouteInput): void;
}) {
  const { session, isEn, isActive } = context;
  const { duplicateSessionId, suggestion } = intake;
  const [selectedMatterId, setSelectedMatterId] = useState(
    suggestion?.matterId ?? intake.targetMatterId ?? '',
  );
  const [createNewMode, setCreateNewMode] = useState(false);
  const [editedTitle, setEditedTitle] = useState<string | null>(null);

  const activeMattersById = new Map(
    workspace.matters.filter((m) => m.status === 'active').map((m) => [m.id, m]),
  );
  const candidateIds = new Set(
    [suggestion?.matterId, intake.targetMatterId, ...(suggestion?.matterIds ?? [])].filter(
      (id): id is string => Boolean(id),
    ),
  );
  const candidateMatters = [...candidateIds]
    .map((id) => activeMattersById.get(id))
    .filter((m): m is NonNullable<typeof m> => Boolean(m));
  const selectedMatter =
    candidateMatters.find((m) => m.id === selectedMatterId) ?? candidateMatters[0];
  const targetDuplicateMatter = intake.targetMatterId
    ? activeMattersById.get(intake.targetMatterId)
    : selectedMatter;

  // Once the user has replied in chat (or queued a reply), the server marks this suggestion stale
  // (for both agent and after_turn suggestions) and rejects card clicks with 409 intake_stale.
  const supersededByReply = Boolean(
    suggestion &&
    (intake.inputRev > (suggestion.suggestedInputRev ?? 0) ||
      Boolean(suggestion.queuedClientMessageIds?.length)),
  );

  const defaultTitle = (suggestion?.title || session.title || (isEn ? 'New requirement' : '新需求'))
    .trim()
    .slice(0, 120);
  const titleValue = (editedTitle ?? defaultTitle).slice(0, 120);
  const cleanTitle = titleValue.trim();
  const suggestionGoal = suggestion?.goal?.trim();
  const joinGoal = suggestionGoal || session.title?.slice(0, 1000) || cleanTitle || defaultTitle;
  const projectPaths = suggestion?.projectPaths?.length ? suggestion.projectPaths : undefined;
  const showCreateForm = !selectedMatter || createNewMode;

  const submitCreate = () => {
    if (busy || !cleanTitle) return;
    onSubmit('apply', {
      decision: 'create_matter',
      title: cleanTitle,
      ...(suggestionGoal && { goal: suggestionGoal }),
      ...(suggestion?.parentId && { parentId: suggestion.parentId }),
      ...(projectPaths && { projectPaths }),
    });
  };

  return (
    <div
      className="matter-intake-card"
      role="region"
      aria-label={isEn ? 'Matter grouping suggestion' : '事项归组建议'}
      data-testid="matter-intake-card"
    >
      <div className="matter-intake-head">
        <Icon name={duplicateSessionId ? 'alert' : 'layers'} size={14} />
        <strong>
          {duplicateSessionId
            ? isEn
              ? 'This task may already be in progress'
              : '这项工作似乎已在进行'
            : isEn
              ? 'Confirm matter grouping'
              : '确认事项归组'}
        </strong>
      </div>

      {suggestion?.reason && <p className="matter-intake-reason">{suggestion.reason}</p>}

      {supersededByReply ? (
        <p
          className="matter-intake-hint"
          data-testid={isActive ? 'matter-intake-pending-reply' : 'matter-intake-superseded-hint'}
        >
          {isActive
            ? isEn
              ? 'Updating matter grouping based on your reply…'
              : '正在按你的回复处理归组…'
            : isEn
              ? 'You already replied in chat — continue there or assign this session from the header menu.'
              : '你已在对话中回复，请继续对话确认或从顶部菜单手动归组。'}
        </p>
      ) : duplicateSessionId ? (
        <div className="matter-intake-controls" data-testid="matter-intake-duplicate-actions">
          <button
            type="button"
            className="matter-intake-btn is-primary"
            data-testid="matter-intake-view-duplicate"
            onClick={() => {
              if (host.previewSession) host.previewSession(duplicateSessionId);
              else host.selectSession(duplicateSessionId);
            }}
          >
            {isEn ? 'View existing chat' : '查看已有会话'}
          </button>
          {targetDuplicateMatter && (
            <button
              type="button"
              className="matter-intake-btn"
              data-testid="matter-intake-continue-join"
              disabled={busy}
              onClick={() =>
                onSubmit('apply', {
                  decision: 'join_as_coordinator',
                  matterId: targetDuplicateMatter.id,
                  goal: joinGoal,
                  ...(projectPaths && { projectPaths }),
                })
              }
            >
              {isEn
                ? `Continue here & join “${targetDuplicateMatter.title}” as lead`
                : `仍在这里做并作为新主控加入「${targetDuplicateMatter.title}」`}
            </button>
          )}
          <button
            type="button"
            className="matter-intake-btn"
            data-testid="matter-intake-continue-standalone"
            disabled={busy}
            onClick={() => onSubmit('dismiss')}
          >
            {isEn ? 'Continue and leave Pilot Mode' : '继续并退出领航模式'}
          </button>
        </div>
      ) : (
        <div className="matter-intake-controls">
          {showCreateForm ? (
            <>
              <input
                type="text"
                className="matter-intake-title-input"
                data-testid="matter-intake-title"
                aria-label={isEn ? 'Requirement matter name' : '需求事项名称'}
                placeholder={isEn ? 'Requirement name' : '输入需求事项名称'}
                maxLength={120}
                value={titleValue}
                disabled={busy}
                onChange={(event) => setEditedTitle(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
                    event.preventDefault();
                    submitCreate();
                  }
                }}
              />
              <button
                type="button"
                className="matter-intake-btn is-primary"
                data-testid="matter-intake-confirm-create"
                disabled={busy || !cleanTitle}
                onClick={submitCreate}
              >
                {isEn ? 'Create & lead' : '新建需求事项并担任主控'}
              </button>
              {selectedMatter && (
                <button
                  type="button"
                  className="matter-intake-btn"
                  disabled={busy}
                  onClick={() => setCreateNewMode(false)}
                >
                  {isEn ? 'Back to candidates' : '返回候选'}
                </button>
              )}
              <button
                type="button"
                className="matter-intake-btn"
                disabled={busy}
                onClick={() => onSubmit('apply', { decision: 'skip_task' })}
              >
                {isEn ? 'Skip once' : '仅忽略本次'}
              </button>
            </>
          ) : (
            <>
              {candidateMatters.length > 1 && (
                <PierSelect
                  className="matter-intake-select"
                  variant="compact"
                  locale={isEn ? 'en' : 'zh'}
                  ariaLabel={isEn ? 'Suggested matters' : '候选事项'}
                  title={isEn ? 'Select candidate matter' : '选择候选事项'}
                  value={selectedMatter.id}
                  disabled={busy}
                  options={candidateMatters.map((m) => ({ value: m.id, label: m.title }))}
                  onChange={setSelectedMatterId}
                />
              )}
              <button
                type="button"
                className="matter-intake-btn is-primary"
                data-testid="matter-intake-confirm-join"
                disabled={busy}
                onClick={() =>
                  onSubmit('apply', {
                    decision: 'join_as_coordinator',
                    matterId: selectedMatter.id,
                    goal: joinGoal,
                    ...(projectPaths && { projectPaths }),
                  })
                }
              >
                {isEn
                  ? `Join “${selectedMatter.title}” as lead`
                  : `作为新主控加入「${selectedMatter.title}」`}
              </button>
              <button
                type="button"
                className="matter-intake-btn"
                data-testid="matter-intake-switch-create"
                disabled={busy}
                onClick={() => setCreateNewMode(true)}
              >
                {isEn ? 'New matter…' : '新建需求事项…'}
              </button>
              <button
                type="button"
                className="matter-intake-btn"
                disabled={busy}
                onClick={() => onSubmit('apply', { decision: 'skip_task' })}
              >
                {isEn ? 'Dismiss' : '忽略'}
              </button>
            </>
          )}
        </div>
      )}
    </div>
  );
}

export function ComposerIntakeDock({
  workspace,
  host,
  client,
  context,
  refreshWorkspaceNow,
}: {
  workspace: MatterWorkspaceSnapshot;
  host: PierWebPluginHost;
  client: MattersClient;
  context: PierWebSlotContexts['composer.top'];
  refreshWorkspaceNow(): Promise<void>;
}) {
  const { session, isEn } = context;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const matching = workspace.intakes?.filter((item) => item.sessionId === session.id);
  const intake =
    matching?.find((item) => item.suggestion || item.pendingWakeup) ??
    matching?.find((item) => item.canUndo);
  if (!intake || intake.manualOverride || intake.undoneAt) return null;

  const isOpenSuggestion =
    (intake.decision === 'suggest_only' || intake.decision === 'duplicate_in_progress') &&
    Boolean(intake.suggestionShownAt) &&
    !intake.suggestionDismissedAt;

  const wakeupFailed = intake.pendingWakeup?.failed;
  const showUndo =
    !isOpenSuggestion &&
    !wakeupFailed &&
    Boolean(intake.canUndo) &&
    (intake.decision === 'create_matter' || intake.decision === 'join_as_coordinator');

  if (!isOpenSuggestion && !wakeupFailed && !showUndo) return null;

  const targetMatter = intake.targetMatterId
    ? workspace.matters.find((m) => m.id === intake.targetMatterId)
    : undefined;

  const ref = { intakeId: intake.requestId, expectedVersion: intake.updatedAt };
  async function run(action: 'apply' | 'dismiss' | 'undo', input?: MatterIntakeRouteInput) {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      if (action === 'apply' && input) {
        await client.applyIntake(session.id, { ...input, ...ref });
      } else if (action === 'dismiss') {
        await client.dismissIntake(session.id, ref);
      } else if (action === 'undo') {
        await client.undoIntake(session.id, ref);
      }
      await refreshWorkspaceNow();
    } catch (err) {
      setError(formatError(err, isEn));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="matter-intake-dock" data-testid="matter-intake-dock">
      {isOpenSuggestion && (
        <IntakeSuggestionCard
          workspace={workspace}
          host={host}
          context={context}
          key={intake.requestId}
          intake={intake}
          busy={busy}
          onSubmit={(action, input) => void run(action, input)}
        />
      )}

      {wakeupFailed && (
        <div
          className="matter-intake-card is-warning"
          role="status"
          data-testid="matter-intake-wakeup-failed"
        >
          <div className="matter-intake-head">
            <Icon name="alert" size={14} />
            <strong>{isEn ? 'Auto-continue did not finish' : '自动续跑未完成'}</strong>
          </div>
          <p className="matter-intake-reason">{wakeupFailed.reason}</p>
        </div>
      )}

      {showUndo && targetMatter && (
        <div className="matter-intake-undo-bar" data-testid="matter-intake-undo-bar">
          <span className="matter-intake-undo-copy">
            <Icon name="layers" size={13} />
            <span>
              {intake.decision === 'create_matter'
                ? isEn
                  ? `Auto-created matter “${targetMatter.title}” as lead`
                  : `已自动新建需求事项「${targetMatter.title}」并担任主控`
                : isEn
                  ? `Auto-joined “${targetMatter.title}” as lead`
                  : `已自动作为主控加入「${targetMatter.title}」`}
            </span>
          </span>
          <button
            type="button"
            className="matter-intake-btn"
            data-testid="matter-intake-undo-btn"
            disabled={busy}
            onClick={() => void run('undo')}
          >
            {isEn ? 'Undo' : '撤销归组'}
          </button>
        </div>
      )}

      {error && (
        <p className="matter-intake-error" role="alert" data-testid="matter-intake-error">
          {error}
        </p>
      )}
    </div>
  );
}
