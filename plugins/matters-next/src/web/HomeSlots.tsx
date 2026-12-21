import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { PierWebSlotContexts } from '@ai-pier/core/plugin';
import {
  deriveGoalFromText,
  extractCreationPayload,
  isUrgentDelegation,
  type Creation,
} from './api.ts';
import { supportsIntake } from '../intake.ts';
import { PierSelect } from '../../../../packages/react/src/primitives/PierSelect.tsx';
import { Icon } from './Icon.tsx';
import type { MattersWebStore } from './store.ts';

export function HomeAttentionSlot({
  store,
  context,
}: {
  store: MattersWebStore;
  context: PierWebSlotContexts['home.attention'];
}) {
  const snap = useSyncExternalStore(store.subscribe, store.getSnapshot);
  const { isEn } = context;

  const urgent = useMemo(() => {
    const list = snap.delegations.filter(isUrgentDelegation);
    list.sort((a, b) => {
      if (a.status !== b.status) return a.status === 'needs-human' ? -1 : 1;
      return b.updatedAt.localeCompare(a.updatedAt);
    });
    return list;
  }, [snap.delegations]);

  if (!urgent.length) return null;

  const uniqueMatterCount = new Set(urgent.map((d) => d.matterId)).size;
  const target = urgent[0];
  const label = isEn
    ? `${uniqueMatterCount} ${uniqueMatterCount === 1 ? 'matter' : 'matters'} waiting for you`
    : `有 ${uniqueMatterCount} 件事等你确认`;

  return (
    <button
      type="button"
      className="mn-home-attention"
      data-testid="mn-home-attention"
      title={target.escalation?.reason || target.goal}
      onClick={() => store.host.selectSession(target.childSessionId)}
    >
      <span className="mn-home-attention-dot" aria-hidden="true" />
      <span>{label}</span>
      <Icon name="arrowRight" size={13} />
    </button>
  );
}

export function HomeContextPillSlot({
  store,
  context,
}: {
  store: MattersWebStore;
  context: PierWebSlotContexts['home.context-pills'];
}) {
  const snap = useSyncExternalStore(store.subscribe, store.getSnapshot);
  const { isEn, busy, pluginData, setPluginData, enableMcp, disableMcp, text = '' } = context;

  const activeMatters = useMemo(
    () => snap.matters.filter((m) => m.status === 'active'),
    [snap.matters],
  );
  const sessionsById = useMemo(
    () => new Map(store.host.getState().sessions.map((s) => [s.id, s])),
    [store, snap.revision],
  );

  const current = useMemo(() => extractCreationPayload(pluginData), [pluginData]);
  const mode = (pluginData['matters-next'] as { mode?: string } | undefined)?.mode;
  const isRemoteTarget = Boolean(context.deviceId);
  const canAutoGroup =
    !isRemoteTarget &&
    supportsIntake(context.agent) &&
    context.supportsPierMcp &&
    snap.settings?.autoGroupEnabled;
  const defaultMode = canAutoGroup && mode === 'auto' ? 'auto' : 'standalone';
  const [open, setOpen] = useState(false);
  const [goalManual, setGoalManual] = useState(() => Boolean(current?.goal));
  const [goalDraft, setGoalDraft] = useState(() => current?.goal ?? '');
  const wrapRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (busy || current || mode === 'standalone') return;
    if (canAutoGroup && mode !== 'auto') setPluginData({ mode: 'auto' });
    if (canAutoGroup === false && mode === 'auto') setPluginData(undefined);
  }, [busy, current, mode, canAutoGroup, setPluginData]);

  useEffect(() => {
    if (!open) return;
    const onDown = (event: PointerEvent) => {
      const target = event.target;
      if (target instanceof Element && target.closest('[data-pier-select-root]')) return;
      if (wrapRef.current && !wrapRef.current.contains(target as Node)) {
        setOpen(false);
      }
    };
    const onKey = (event: KeyboardEvent) => {
      if (
        event.key === 'Escape' &&
        !document.querySelector(
          '[data-pier-select-root].pier-select-popover, [data-pier-select-root].pier-select-sheet-backdrop',
        )
      ) {
        setOpen(false);
      }
    };
    document.addEventListener('pointerdown', onDown, true);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onDown, true);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  // Keep collaborative MCP strictly synchronized: grant for lead/delegated, revoke for standalone/filed.
  const isCollaborative = Boolean(
    current && (current.role === 'coordinator' || current.supervisorSessionId),
  );
  useEffect(() => {
    if (isCollaborative) enableMcp();
    else disableMcp?.();
  }, [isCollaborative, enableMcp, disableMcp]);

  // Keep manual/seeded goal and auto-extracted goal strictly separated on a single commit.
  const targetKey = `${current?.matterId ?? ''}:${current?.supervisorSessionId ?? ''}`;
  const prevTargetKeyRef = useRef(targetKey);
  const lastWrittenGoalRef = useRef<string | undefined>(current?.goal);
  const derivedGoal = useMemo(() => deriveGoalFromText(text), [text]);
  const isDelegated = Boolean(current?.matterId && current.supervisorSessionId);

  // Leads must run on this host; switching target device to remote downgrades coordinator to worker/filed.
  useEffect(() => {
    if (busy || !isRemoteTarget || !current?.matterId || current.role !== 'coordinator') return;
    const coords = store.getActiveCoordinators(current.matterId);
    if (coords.length > 0) {
      const derived = derivedGoal || undefined;
      setPluginData({
        matterId: current.matterId,
        role: 'member',
        contextMode: 'collaborate',
        supervisorSessionId: coords[0].sessionId,
        ...(derived && { goal: derived }),
      } satisfies Creation);
      enableMcp();
    } else {
      setPluginData({
        matterId: current.matterId,
        role: 'member',
        contextMode: 'organize',
      } satisfies Creation);
      disableMcp?.();
    }
  }, [busy, isRemoteTarget, current, store, derivedGoal, setPluginData, enableMcp, disableMcp]);
  // Apply a drawer-provided goal before the input can display the prior prompt's first sentence.
  useLayoutEffect(() => {
    const incomingGoal = current?.goal ?? '';
    const externalGoalSeeded = Boolean(incomingGoal && incomingGoal !== lastWrittenGoalRef.current);
    const targetChanged = prevTargetKeyRef.current !== targetKey;

    if (externalGoalSeeded) {
      prevTargetKeyRef.current = targetKey;
      lastWrittenGoalRef.current = incomingGoal;
      setGoalManual(true);
      setGoalDraft(incomingGoal);
      return;
    }

    if (targetChanged) {
      prevTargetKeyRef.current = targetKey;
      setGoalManual(Boolean(incomingGoal));
      setGoalDraft(incomingGoal);
      if (incomingGoal) {
        lastWrittenGoalRef.current = incomingGoal;
        return;
      }
      lastWrittenGoalRef.current = undefined;
    }

    if (!isDelegated || !current?.matterId || !current.supervisorSessionId) return;
    // Keep only manual edits in local state. Mirroring an auto goal here schedules a
    // second render before the host has acknowledged the new plugin data.
    const nextGoal = !targetChanged && goalManual ? goalDraft.trim() : derivedGoal;
    if (nextGoal !== incomingGoal) {
      lastWrittenGoalRef.current = nextGoal || undefined;
      setPluginData({
        matterId: current.matterId,
        role: 'member',
        contextMode: 'collaborate',
        supervisorSessionId: current.supervisorSessionId,
        ...(nextGoal && { goal: nextGoal }),
        ...(current.acceptanceCriteria && { acceptanceCriteria: current.acceptanceCriteria }),
        ...(current.maxAutoRounds !== undefined && { maxAutoRounds: current.maxAutoRounds }),
      } satisfies Creation);
    }
  }, [targetKey, isDelegated, current, goalManual, goalDraft, derivedGoal, setPluginData]);

  const selectedMatter = current?.matterId
    ? snap.matters.find((m) => m.id === current.matterId)
    : undefined;
  const matterCoordinators = useMemo(
    () => (current?.matterId ? store.getActiveCoordinators(current.matterId) : []),
    [store, current?.matterId, snap.bindings],
  );

  const supervisorTitle = current?.supervisorSessionId
    ? sessionsById.get(current.supervisorSessionId)?.title ||
      snap.bindings.find((b) => b.sessionId === current.supervisorSessionId)?.summary ||
      current.supervisorSessionId.slice(0, 8)
    : '';

  let pillLabel: string;
  if (current?.matterId) {
    const mName = selectedMatter?.title || (isEn ? 'Matter' : '事项');
    if (current.role === 'coordinator') {
      pillLabel = isEn ? `${mName} · Lead` : `${mName} · 主控`;
    } else if (current.supervisorSessionId) {
      pillLabel = isEn
        ? `${mName} · Supervised by ${supervisorTitle}`
        : `${mName} · 由「${supervisorTitle}」托管`;
    } else {
      pillLabel = isEn ? `${mName} · Filed` : `${mName} · 仅归类`;
    }
  } else if (defaultMode === 'auto') {
    pillLabel = isEn ? 'Auto-group' : '自动归组';
  } else {
    pillLabel = isEn ? 'Standalone' : '保持独立';
  }

  function pickDefault(next: 'auto' | 'standalone') {
    setGoalManual(false);
    setGoalDraft('');
    prevTargetKeyRef.current = ':';
    lastWrittenGoalRef.current = undefined;
    setPluginData({ mode: next });
    disableMcp?.();
    setOpen(false);
  }

  function pickMatter(
    matterId: string,
    mode: 'coordinator' | 'worker' | 'organize',
    supId?: string,
  ) {
    if (mode === 'coordinator') {
      setGoalManual(false);
      setGoalDraft('');
      prevTargetKeyRef.current = `${matterId}:`;
      lastWrittenGoalRef.current = undefined;
      setPluginData({
        matterId,
        role: 'coordinator',
        contextMode: 'collaborate',
      } satisfies Creation);
      enableMcp();
      return;
    }
    if (mode === 'organize') {
      setGoalManual(false);
      setGoalDraft('');
      prevTargetKeyRef.current = `${matterId}:`;
      lastWrittenGoalRef.current = undefined;
      setPluginData({
        matterId,
        role: 'member',
        contextMode: 'organize',
      } satisfies Creation);
      disableMcp?.();
      return;
    }
    const coords = store.getActiveCoordinators(matterId);
    const chosenSup = supId ?? coords[0]?.sessionId;
    if (!chosenSup) {
      setGoalManual(false);
      setGoalDraft('');
      prevTargetKeyRef.current = `${matterId}:`;
      lastWrittenGoalRef.current = undefined;
      if (isRemoteTarget) {
        setPluginData({
          matterId,
          role: 'member',
          contextMode: 'organize',
        } satisfies Creation);
        disableMcp?.();
        return;
      }
      setPluginData({
        matterId,
        role: 'coordinator',
        contextMode: 'collaborate',
      } satisfies Creation);
      enableMcp();
      return;
    }
    const sameMatter = current?.matterId === matterId;
    const preservedGoal = sameMatter
      ? (goalManual ? goalDraft.trim() : current?.goal?.trim()) || derivedGoal
      : derivedGoal;
    const nextGoal = preservedGoal || undefined;
    if (!sameMatter) {
      setGoalManual(false);
      setGoalDraft('');
    }
    prevTargetKeyRef.current = `${matterId}:${chosenSup}`;
    lastWrittenGoalRef.current = nextGoal;
    setPluginData({
      matterId,
      role: 'member',
      contextMode: 'collaborate',
      supervisorSessionId: chosenSup,
      ...(nextGoal && { goal: nextGoal }),
      ...(sameMatter &&
        current?.acceptanceCriteria && { acceptanceCriteria: current.acceptanceCriteria }),
      ...(sameMatter &&
        current?.maxAutoRounds !== undefined && { maxAutoRounds: current.maxAutoRounds }),
    } satisfies Creation);
    enableMcp();
  }

  return (
    <div className="mn-home-pills" ref={wrapRef}>
      <button
        type="button"
        className={'mn-ctx-pill' + (current?.matterId ? ' is-bound' : '')}
        data-testid="mn-home-scope-pill"
        data-pier-env-summary={pillLabel}
        data-pier-env-tone={
          current?.matterId ? 'bound' : defaultMode === 'auto' ? 'auto' : 'standalone'
        }
        aria-haspopup="menu"
        aria-expanded={open}
        disabled={busy}
        onClick={() => setOpen((prev) => !prev)}
      >
        <Icon name={current?.matterId ? 'folder' : 'sparkles'} size={13} />
        <span className="mn-ctx-pill-label">{pillLabel}</span>
        <Icon name="chevronDown" size={12} />
      </button>

      {isDelegated && (
        <label className="mn-home-goal-pill" data-testid="mn-home-goal-pill">
          <span className="mn-home-goal-tag">{isEn ? 'Goal' : '目标'}</span>
          <input
            type="text"
            data-testid="mn-home-goal-input"
            disabled={busy}
            value={goalManual ? goalDraft : derivedGoal}
            placeholder={isEn ? 'Auto-filled from first sentence' : '自动取首句，可编辑'}
            onChange={(e) => {
              const val = e.target.value;
              setGoalManual(Boolean(val.trim()));
              setGoalDraft(val);
              if (current?.matterId && current.supervisorSessionId) {
                const effective = val.trim() || derivedGoal;
                lastWrittenGoalRef.current = effective || undefined;
                setPluginData({
                  matterId: current.matterId,
                  role: 'member',
                  contextMode: 'collaborate',
                  supervisorSessionId: current.supervisorSessionId,
                  ...(effective && { goal: effective }),
                  ...(current.acceptanceCriteria && {
                    acceptanceCriteria: current.acceptanceCriteria,
                  }),
                  ...(current.maxAutoRounds !== undefined && {
                    maxAutoRounds: current.maxAutoRounds,
                  }),
                } satisfies Creation);
              }
            }}
          />
        </label>
      )}

      {open && (
        <div
          className="mn-popover"
          role="menu"
          data-testid="mn-home-scope-popover"
          data-pier-floating-overlay="popover"
          aria-label={isEn ? 'Conversation grouping' : '归属模式'}
        >
          <button
            type="button"
            role="menuitemradio"
            aria-checked={!current && defaultMode === 'auto'}
            className={'mn-pop-opt' + (!current && defaultMode === 'auto' ? ' is-active' : '')}
            data-testid="mn-scope-auto"
            disabled={!canAutoGroup}
            onClick={() => pickDefault('auto')}
          >
            <strong>{isEn ? 'Auto-group' : '自动归组'}</strong>
            <small>
              {canAutoGroup
                ? isEn
                  ? 'Group tasks by matter and keep questions standalone'
                  : '按任务归入事项，问答和调研保持独立'
                : isEn
                  ? 'Requires auto-grouping and a supported local runtime'
                  : '需启用自动归组并使用支持此功能的本机运行时'}
            </small>
          </button>

          <button
            type="button"
            role="menuitemradio"
            aria-checked={!current && defaultMode === 'standalone'}
            className={
              'mn-pop-opt' + (!current && defaultMode === 'standalone' ? ' is-active' : '')
            }
            data-testid="mn-scope-standalone"
            onClick={() => pickDefault('standalone')}
          >
            <strong>{isEn ? 'Keep standalone' : '保持独立'}</strong>
            <small>
              {isEn
                ? 'Do not attach to any matter or inject matter context'
                : '不归入任何事项，不注入事项上下文'}
            </small>
          </button>

          {activeMatters.length > 0 && (
            <>
              <div className="mn-pop-sep" role="separator" />
              <div className="mn-pop-section">
                {isEn ? 'Join an existing matter' : '指定已有事项'}
              </div>
              {activeMatters.map((matter) => {
                const active = current?.matterId === matter.id;
                const coords = store.getActiveCoordinators(matter.id);
                return (
                  <button
                    key={matter.id}
                    type="button"
                    role="menuitemradio"
                    aria-checked={active}
                    className={'mn-pop-opt' + (active ? ' is-active' : '')}
                    data-testid={`mn-scope-matter-${matter.id}`}
                    onClick={() =>
                      pickMatter(
                        matter.id,
                        coords.length ? 'worker' : isRemoteTarget ? 'organize' : 'coordinator',
                      )
                    }
                  >
                    <strong>{matter.title}</strong>
                    {matter.summary && <small>{matter.summary}</small>}
                  </button>
                );
              })}
            </>
          )}

          {current?.matterId && (
            <>
              <div className="mn-pop-sep" role="separator" />
              <div className="mn-pop-subpanel">
                <span className="mn-pop-section">{isEn ? 'Role in matter' : '加入方式'}</span>
                <div className="mn-seg-row">
                  <button
                    type="button"
                    disabled={isRemoteTarget}
                    title={
                      isRemoteTarget
                        ? isEn
                          ? 'Leads must run on this host; remote devices can run execution or filed chats'
                          : '主控仅支持本机会话，远端设备可作为干活对话或仅归类'
                        : undefined
                    }
                    className={current.role === 'coordinator' ? 'is-active' : ''}
                    onClick={() => pickMatter(current.matterId!, 'coordinator')}
                  >
                    {isEn ? 'Lead' : '开新主控'}
                  </button>
                  <button
                    type="button"
                    disabled={matterCoordinators.length === 0}
                    className={current.supervisorSessionId ? 'is-active' : ''}
                    onClick={() =>
                      pickMatter(
                        current.matterId!,
                        'worker',
                        current.supervisorSessionId ?? matterCoordinators[0]?.sessionId,
                      )
                    }
                  >
                    {isEn ? 'Execution' : '干活对话'}
                  </button>
                  <button
                    type="button"
                    className={
                      current.role !== 'coordinator' && !current.supervisorSessionId
                        ? 'is-active'
                        : ''
                    }
                    onClick={() => pickMatter(current.matterId!, 'organize')}
                  >
                    {isEn ? 'Filed' : '仅归类'}
                  </button>
                </div>

                {current.supervisorSessionId && matterCoordinators.length > 1 && (
                  <label className="mn-pop-select">
                    <span>{isEn ? 'Lead' : '主控'}</span>
                    <PierSelect
                      ariaLabel={isEn ? 'Lead' : '主控'}
                      title={isEn ? 'Select lead' : '选择主控'}
                      testId="mn-home-scope-lead-select"
                      variant="compact"
                      locale={isEn ? 'en' : 'zh'}
                      value={current.supervisorSessionId}
                      options={matterCoordinators.map((c) => ({
                        value: c.sessionId,
                        label: sessionsById.get(c.sessionId)?.title || c.summary || c.sessionId,
                      }))}
                      onChange={(next) => pickMatter(current.matterId!, 'worker', next)}
                    />
                  </label>
                )}
              </div>
            </>
          )}

          <div className="mn-pop-sep" role="separator" />
          <button
            type="button"
            className="mn-pop-opt is-action"
            onClick={() => {
              setOpen(false);
              store.openCreateMatter();
            }}
          >
            <strong>{isEn ? '+ New matter…' : '＋ 新建事项…'}</strong>
          </button>
        </div>
      )}
    </div>
  );
}
