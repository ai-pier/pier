import { useEffect, useId, useMemo, useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import type { RuntimeSource, Session } from '@ai-pier/core';
import type { PierWebPluginHost } from '@ai-pier/core/plugin';
import {
  matterLimits,
  type BootstrapMatterResult,
  type Matter,
  type MatterDefaultPermissionMode,
} from '../model.ts';
import {
  COORDINATOR_COLDSTART_PREVIEW_EN,
  COORDINATOR_COLDSTART_PREVIEW_ZH,
} from '../cold-start.ts';
import type { MattersClient } from '../client.ts';
import { Icon } from './Icon.tsx';
import { MatterBootstrapSection } from './MatterBootstrapSection.tsx';
import { MatterCreateAdvancedSection } from './MatterCreateAdvancedSection.tsx';
import { MatterQuickCreateAssist } from './MatterQuickCreateAssist.tsx';
import { deriveCreateLaunchDefaults, matterTitlePath } from './matter-create-helpers.ts';

export interface MatterCreateFormProps {
  client: MattersClient;
  matters: readonly Matter[];
  sessions: readonly Session[];
  selectedSessionId?: string;
  runtimes: readonly RuntimeSource[];
  isEn: boolean;
  createParentId?: string | null;
  error: string;
  onError(message: string): void;
  onClose(): void;
  onCreated(matterId: string): void;
  onBootstrapped?(result: BootstrapMatterResult): void | Promise<void>;
  onAssist?: PierWebPluginHost['configureWithCoordinator'];
  onOpenImportGroups?(): void;
  onInvalidate(): void;
}

export function MatterCreateForm({
  client,
  matters,
  sessions,
  selectedSessionId,
  runtimes,
  isEn,
  createParentId,
  error,
  onError,
  onClose,
  onCreated,
  onBootstrapped,
  onAssist,
  onOpenImportGroups,
  onInvalidate,
}: MatterCreateFormProps) {
  const manualFormId = useId();
  const { currentSession, agentOptions, defaultAgent, defaultCwd, recentCwds } = useMemo(
    () => deriveCreateLaunchDefaults(sessions, selectedSessionId, runtimes),
    [sessions, selectedSessionId, runtimes],
  );

  const [newTitle, setNewTitle] = useState('');
  const [newSummary, setNewSummary] = useState('');
  const [newParentId, setNewParentId] = useState<string>(createParentId ?? '');
  const [newMaxRounds, setNewMaxRounds] = useState<number>(matterLimits.defaultMaxAutoRounds);
  const [newAutoWake, setNewAutoWake] = useState(true);
  const [newPermissionMode, setNewPermissionMode] = useState<MatterDefaultPermissionMode | ''>('');
  const [launchCoordinator, setLaunchCoordinator] = useState(false);
  const [launchPrompt, setLaunchPrompt] = useState('');
  const [launchAgent, setLaunchAgent] = useState(defaultAgent);
  const [launchCwd, setLaunchCwd] = useState(defaultCwd);

  useEffect(() => setNewParentId(createParentId ?? ''), [createParentId]);
  useEffect(() => {
    if (!launchAgent && defaultAgent) setLaunchAgent(defaultAgent);
  }, [defaultAgent, launchAgent]);
  useEffect(() => {
    if (!launchCwd && defaultCwd) setLaunchCwd(defaultCwd);
  }, [defaultCwd, launchCwd]);

  const activeMatters = useMemo(() => matters.filter((m) => m.status === 'active'), [matters]);
  const selectedParent = useMemo(
    () => (newParentId ? matters.find((m) => m.id === newParentId) : undefined),
    [matters, newParentId],
  );
  // Only expose an explicitly selected session to quick-assist (never fall back to sessions[0]).
  const explicitSelectedSession = useMemo(
    () => (selectedSessionId ? sessions.find((s) => s.id === selectedSessionId) : undefined),
    [sessions, selectedSessionId],
  );

  const createMutation = useMutation({
    mutationFn: () => {
      const trimmedPrompt = launchPrompt.trim();
      const trimmedCwd = launchCwd.trim();
      const inheritedDeviceId =
        launchCoordinator &&
        currentSession?.device?.id &&
        launchAgent === currentSession.agent &&
        trimmedCwd === (currentSession.cwd ?? '')
          ? currentSession.device.id
          : undefined;
      return client.bootstrapMatter({
        title: newTitle.trim(),
        parentId: newParentId || null,
        summary: newSummary.trim() || undefined,
        policy: {
          defaultMaxAutoRounds: newMaxRounds,
          autoWakeSupervisors: newAutoWake,
          ...(newPermissionMode && { defaultPermissionMode: newPermissionMode }),
        },
        ...(launchCoordinator && {
          ...(trimmedPrompt
            ? { prompt: trimmedPrompt }
            : { launchCoordinator: true, locale: isEn ? 'en' : 'zh' }),
          ...(launchAgent && { agent: launchAgent }),
          cwd: trimmedCwd,
          ...(inheritedDeviceId && { deviceId: inheritedDeviceId }),
        }),
      });
    },
    onSuccess: async (result) => {
      onError('');
      setNewTitle('');
      setNewSummary('');
      setNewPermissionMode('');
      setLaunchCoordinator(false);
      setLaunchPrompt('');
      onInvalidate();
      if (result.coordinatorSessionId && onBootstrapped) {
        await onBootstrapped(result);
      } else {
        onCreated(result.matter.id);
      }
    },
    onError: (err) =>
      onError(err instanceof Error ? err.message : isEn ? 'Operation failed' : '操作失败'),
  });

  const canSubmit = Boolean(
    newTitle.trim() && (!launchCoordinator || launchCwd.trim()) && !createMutation.isPending,
  );

  return (
    <div className="matter-create-form">
      <div className="matter-create-scroll">
        {onOpenImportGroups && (
          <div className="matter-create-import-entry">
            <span>
              {isEn
                ? 'Already organized sessions in Codex?'
                : '已在 Codex 等运行时按分组整理过会话？'}
            </span>
            <button
              type="button"
              className="matter-create-import-entry-btn"
              data-testid="matter-create-import-groups-btn"
              onClick={onOpenImportGroups}
            >
              <Icon name="layers" size={12} />
              <span>{isEn ? 'Import local groups' : '导入本地分组'}</span>
            </button>
          </div>
        )}
        {onAssist && (
          <>
            <MatterQuickCreateAssist
              isEn={isEn}
              selectedParentId={selectedParent?.id}
              selectedParentPath={
                selectedParent ? matterTitlePath(matters, selectedParent) : undefined
              }
              selectedSessionId={explicitSelectedSession?.id}
              selectedSessionTitle={
                explicitSelectedSession
                  ? explicitSelectedSession.customTitle || explicitSelectedSession.title
                  : undefined
              }
              onAssist={onAssist}
              onClose={onClose}
            />
            <div className="matter-create-divider" role="separator">
              <span>{isEn ? 'Or fill in matter details manually' : '或手动填写事项详情'}</span>
            </div>
          </>
        )}

        <form
          id={manualFormId}
          className="matter-create-manual-form"
          onSubmit={(e) => {
            e.preventDefault();
            if (canSubmit) createMutation.mutate();
          }}
        >
          {error && (
            <p role="alert" className="problem matter-create-alert">
              {error}
            </p>
          )}

          {selectedParent && (
            <div className="matter-create-parent-crumb" data-testid="matter-create-parent-crumb">
              <Icon name="folder" size={13} />
              <span className="matter-create-parent-crumb-label">
                {isEn ? 'Parent:' : '所属上级：'}
              </span>
              <strong title={matterTitlePath(matters, selectedParent)}>
                {matterTitlePath(matters, selectedParent)}
              </strong>
            </div>
          )}

          <label className="matter-create-field">
            <span className="matter-create-label">{isEn ? 'Title' : '名称'}</span>
            <input
              type="text"
              required
              maxLength={120}
              className="matter-create-title-input"
              data-testid="matter-create-title"
              placeholder={
                isEn ? 'e.g. Release prep / Performance tuning' : '例如：发布准备 / 性能优化'
              }
              value={newTitle}
              onChange={(e) => setNewTitle(e.target.value)}
            />
          </label>

          <label className="matter-create-field">
            <span className="matter-create-label">
              <span>{isEn ? 'Description' : '说明'}</span>
              <span className="matter-create-optional">{isEn ? 'Optional' : '选填'}</span>
            </span>
            <textarea
              rows={2}
              maxLength={2000}
              className="matter-create-summary-input"
              data-testid="matter-create-summary"
              placeholder={
                isEn
                  ? 'Briefly note the goal or repository (optional)'
                  : '一句话说明目标或仓库（可选）'
              }
              value={newSummary}
              onChange={(e) => setNewSummary(e.target.value)}
            />
          </label>

          <MatterBootstrapSection
            isEn={isEn}
            launchCoordinator={launchCoordinator}
            launchPrompt={launchPrompt}
            launchAgent={launchAgent}
            launchCwd={launchCwd}
            agentOptions={agentOptions}
            recentCwds={recentCwds}
            canQuickSubmit={Boolean(canSubmit && launchCoordinator)}
            onToggleLaunch={setLaunchCoordinator}
            onPromptChange={(next) => {
              setLaunchPrompt(next);
              if (next.trim()) setLaunchCoordinator(true);
            }}
            onFillTemplate={() => {
              setLaunchCoordinator(true);
              setLaunchPrompt(
                isEn ? COORDINATOR_COLDSTART_PREVIEW_EN : COORDINATOR_COLDSTART_PREVIEW_ZH,
              );
            }}
            onAgentChange={setLaunchAgent}
            onCwdChange={setLaunchCwd}
            onQuickSubmit={() => createMutation.mutate()}
          />

          <MatterCreateAdvancedSection
            isEn={isEn}
            matters={matters}
            activeMatters={activeMatters}
            parentId={newParentId}
            selectedParentTitle={selectedParent?.title}
            permissionMode={newPermissionMode}
            maxRounds={newMaxRounds}
            autoWake={newAutoWake}
            onParentChange={setNewParentId}
            onPermissionChange={setNewPermissionMode}
            onMaxRoundsChange={setNewMaxRounds}
            onAutoWakeChange={setNewAutoWake}
          />
        </form>
      </div>

      <div className="matter-create-footer">
        <button type="button" className="matter-create-cancel" onClick={onClose}>
          {isEn ? 'Cancel' : '取消'}
        </button>
        <button
          type="submit"
          form={manualFormId}
          className="matter-create-submit"
          data-testid="matter-create-submit"
          disabled={!canSubmit}
        >
          {createMutation.isPending
            ? launchCoordinator
              ? isEn
                ? 'Launching…'
                : '创建并启动中…'
              : isEn
                ? 'Creating…'
                : '创建中…'
            : launchCoordinator
              ? isEn
                ? 'Create & Launch Lead'
                : '创建并启动主控'
              : isEn
                ? 'Create Matter'
                : '创建事项'}
        </button>
      </div>
    </div>
  );
}
